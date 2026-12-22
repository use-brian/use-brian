# Model profile fallback for chat

Both fallback options are **off by default**. Migration `8412_model_profile_fallback.sql` drops the old connection-wide outage and Qwen quota backup columns. Those settings did not authorize the new combination of destinations and failures. Upgrade the API and database together; older API versions still expect those columns. Re-enable the options you want after upgrading or restoring to a new installation.

## Setup

Open **Settings → Models → Providers**. Configure the primary profile, not its connection or routing tier. A profile assigned to multiple tiers has one policy. Workspace owners and admins manage custom profiles, pinned managed models, workspace Gemini models and each Aliyun Token Plan model. The signed-in subscriber manages their own international Qwen Coding Plan policy.

- **Fallback model**: choose another verified workspace profile, or **Off**. A different provider or model ID is fine. The backup must support tools and, if the primary supports images, images too. The configured provider authenticates the custom connection. A key prefix does not establish permission to share a subscription. Deleting the backup clears its selection.
- **Use deployment provider as fallback**: independently enable the server's configured provider. This switch appears only with a registered environment provider: Gemini API key, Vertex project, DashScope API key or enabled Anthropic API key. A personal subscription, OAuth login, hosted credential pool alone or custom connection does not enable it. Only a compatible deployment model can serve the call.

Each destination can receive conversation history, attachments and tool results and may charge for usage. Confirm only if sharing is appropriate and your provider permits this use. Set any spending limits with the provider. Brian uses the destination's configured credentials and does not forward the primary's key.

**Alibaba Cloud:** follow the [subscription authorization requirements](qwen-coding-plan.md) before connecting either plan. Verification or a Brian configuration switch is not provider permission. For a PAYG backup, create a verified custom profile using a separate ordinary key and the compatible-mode URL for its region (for example `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` for Singapore).

## When Brian switches

Each chat model call starts on the primary. If it fails before output, Brian tries the selected custom profile, then the deployment provider if enabled. Unconfigured or unavailable destinations are skipped. The second switch requires another eligible failure. Brian never follows a backup's own policy. A tool follow-up starts on the primary again with the conversation history. Chat replies do not include a notice when a profile fallback is used.

Eligible failures are recognized [subscription allocation exhaustion](https://www.alibabacloud.com/help/en/model-studio/error-code) (hour, week or month), HTTP 429 after provider retries, and HTTP 500, 502 or 503. Network failures, timeouts (including 504), empty responses, cancellation, access or configuration errors, invalid requests or models and context overflow do not trigger a switch. Brian does not replay partial text, reasoning or tool calls.

This policy applies to interactive web and channel responses, subject to the primary's own restrictions. Personal Coding Plan remains private web chat only. It does not grant fallback permission to background jobs, workers, browser tools or the public API. Built-in Auto routing is separate from selecting a profile.

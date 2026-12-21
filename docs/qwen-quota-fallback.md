# Qwen subscription fallback for chat

This is an opt-in Brian routing policy, not an Alibaba Cloud billing setting. It is **off by default**. Check [Coding Plan usage restrictions](https://www.alibabacloud.com/help/en/model-studio/coding-plan-faq) first. Alibaba Cloud restricts use in application backends, automated workloads and shared subscriptions. Do not use a Coding Plan key here unless Alibaba Cloud has confirmed your use is permitted. Otherwise use a standard pay-as-you-go endpoint alone.

## Workspace setup

1. Apply migration `8407_custom_llm_quota_fallback.sql` with the regular API migrations. As a workspace admin, open **Settings → Models → Providers**.
2. Create two OpenAI-compatible connections with separate keys. For international Coding Plan, use `https://coding-intl.dashscope.aliyuncs.com/v1` and the plan key. For the backup, use the standard Model Studio compatible-mode URL for the PAYG key’s region (for example `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` for Singapore).
3. Verify a profile with the same model ID on both connections. Both must support tools. If the primary supports images, the backup must too. Make the subscription profile the chat selection or tier default.
4. On the subscription profile, choose the PAYG profile under **Backup when Qwen subscription quota runs out**. Confirm that the backup may receive the conversation and incur charges. Brian does not impose a PAYG spending cap. Configure billing controls with the provider before enabling this.

Select **Off** to disable the backup. Deleting the destination also clears the setting. The built-in model outage switch is independent; leave it off if only the two custom endpoints should be used.

## Runtime behavior

Web and channel chat try the primary on every model call. A [documented allocation error](https://www.alibabacloud.com/help/en/model-studio/error-code) for the five-hour, weekly or monthly window before output starts allows one backup attempt. Ordinary rate limits, concurrency limits and short-term resource throttling do not activate this backup. Brian does not replay a partial answer or follow the backup’s own fallback policy.

A backup response triggers a notice. The next call, even a tool follow-up, tries the primary again with the conversation history. This costs an extra failed request while quota remains exhausted, but avoids guessing the reset time. There is no timer or background polling. The policy does not apply to scheduled jobs, the public API or browser-tool credentials.

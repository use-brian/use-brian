# Workspace Aliyun Token Plan and personal Qwen Coding Plan

**Leave both connections off unless Alibaba Cloud has expressly authorized your deployment.** [Aliyun Token Plan terms](https://help.aliyun.com/zh/model-studio/token-plan-permissions-and-usage) limit use to interactive tools and exclude custom application backends, automated scripts and non-interactive batch calls. Brian uses an application backend, even for a private web chat. Check the [international Coding Plan restrictions](https://www.alibabacloud.com/help/en/model-studio/coding-plan-faq) separately. An operator flag or successful verification is not permission. Use ordinary DashScope pay-as-you-go (PAYG) if in doubt.

## Operator setup

1. Use a self-managed OSS or Outpost installation with a normal deployment provider. Personal subscriptions do not supply deployment credentials. Hosted Cloud Run is excluded.
2. Run the regular API migrations, through `8410_workspace_aliyun_token_plan.sql`. Configure the restricted application database connection (`DATABASE_URL_APP` for PostgreSQL) so row-level security applies.
3. Set `LLM_PROVIDER_KEY_ENCRYPTION_KEY` on the API to a stable base64-encoded 32-byte key. For a new installation, generate one with `openssl rand -base64 32`. Keep it in your secret manager and consistent across replicas. Do not overwrite an existing key: other encrypted provider settings use it too.
4. Enable only the authorized product by setting its API flag to `true`, then restart the API. Both default to `false`. A missing or invalid encryption key disables the connections.

| Product | API flag | Fixed OpenAI-compatible base URL |
| --- | --- | --- |
| [International Coding Plan](https://www.alibabacloud.com/help/en/model-studio/coding-plan) | `QWEN_CODING_PLAN_ENABLED` | `https://coding-intl.dashscope.aliyuncs.com/v1` |
| [Beijing Token Plan](https://help.aliyun.com/zh/model-studio/token-plan-overview) | `ALIYUN_TOKEN_PLAN_ENABLED` | `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` |

Both products issue `sk-sp-` keys. Choose the product that issued the key; Brian does not try other endpoints. Mainland **Coding Plan** is a third product, not the Beijing **Token Plan**. Never put a personal key in `DASHSCOPE_API_KEY`, another deployment provider, a workspace connection, or a shared team seat. Keep credentials and request bodies out of reverse-proxy logs.

Deployment providers, rotated credentials and workspace Gemini settings accept keys regardless of prefix. The configured provider authenticates the key; the prefix does not change the destination. Workspace custom endpoints, including quota backups, are independent of both plan flags. Brian sends the supplied key to the configured URL during verification without checking the provider against the key prefix. Verify the destination and your permission to use the key for the workspace before saving. A quota backup needs a different key.

## Connect and use

In **Settings → Models → Providers**, paste the authorized API key into the matching product and region’s password field and choose **Save**. Brian immediately shows **Verifying…** and sends a short streaming tool-call test to that product. This can consume allowance. The status changes to **Connected** only after verification and encrypted storage succeed. A failed replacement leaves the old connection intact. Status reads return only availability and connection state, not remaining quota. Disconnect removes the saved key, not the provider subscription. Stop active turns before disconnecting or disabling a flag. Turning a flag off does not erase credentials; revoke compromised keys with Alibaba Cloud. After portable restore, reconnect on the new installation.

**Beijing Token Plan (workspace).** An owner or admin saves a key authorized for workspace use. Brian never promotes a previously saved private key. Under **Models → Routing → Tier routing**, select an Aliyun Token Plan model for Standard, Pro, Max or Research. Connecting alone leaves Auto and existing assignments unchanged. Members use the normal tiers. The key belongs to the workspace, not the admin. Disconnecting hides the choices and leaves saved routes unavailable until an admin reconnects or changes them. The [text model list](https://help.aliyun.com/zh/model-studio/token-plan-personal-overview) excludes the automatic router and media generators. Save tests Qwen 3.7 Plus, not access to every model. The price table below describes personal plans, not workspace usage rights.

**International Coding Plan (personal).** The key belongs to the member and is removed with membership. In full-page **Chat**, open a private personal conversation, choose **Qwen 3.7 Plus** with the matching plan label, and send to one assistant. Selection belongs to this conversation, not a workspace default. The main call uses `qwen3.7-plus`. It cannot run as Research, a queued or resumed request, a shared conversation, a worker, a schedule or a programmatic API call. New image attachments are unsupported here. Stay on the page; leaving or losing the direct connection interrupts generation. If interrupted, check the transcript and any tool effects before resending. A new session ID alone does not confirm that your message was saved.

A missing connection, exhausted allowance or provider error does **not** switch the answer to another plan, a workspace model or PAYG. Tool follow-ups may make multiple subscription calls. Brian attributes the main model to a user key with zero platform inference cost. Workspace budget checks still apply. Separate services such as transcription, PDF reading, workers and background processing use their own configured providers and can incur charges. The [workspace quota fallback](qwen-quota-fallback.md) is a different admin policy with separately authorized credentials and an optional paid backup; it never reads these personal keys.

## Beijing personal monthly prices

| Tier | Monthly price | Eligible new-user offer | Monthly Credits | Concurrent agents |
| --- | ---: | ---: | ---: | ---: |
| Lite | ¥39 | ¥19.50 | 20,000 | 1–2 |
| Essential | ¥79 | ¥39.50 | 45,000 | 2–3 |
| Standard | ¥139 | — | 80,000 | 3–4 |
| Pro | ¥312 | — | 200,000 | 6–8 |

Offers end at **00:00 on 1 January 2027 (UTC+8)**. The [Aliyun console](https://bailian.console.aliyun.com/cn-beijing/subscription/overview) controls current prices and eligibility. These are subscription allowances, **not** per-token rates, Brian credits or a PAYG cost estimate. Consumption depends on model and usage. Check [individual usage](https://bailian.console.aliyun.com/cn-beijing/subscription/token-plan/personal/usage-detail) for actual consumption.

The [monthly allowance](https://help.aliyun.com/zh/model-studio/token-plan-usage-quota) resets on the subscription anniversary without rollover. Upgrades prorate additional allowance without resetting usage. An active subscriber can add up to five concurrent ¥100 packs of 20,000 Credits each. Monthly Credits are used first; packs expire after one month without refund. When available Credits run out, calls that need Credits stop rather than switching to PAYG. See the [personal plan details](https://help.aliyun.com/zh/model-studio/token-plan-personal-overview). International Coding Plan uses separate request limits, not this table.

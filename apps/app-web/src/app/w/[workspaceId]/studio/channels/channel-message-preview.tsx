import { Eye, Mail, MountainSnow } from "lucide-react";
import { AssistantAvatar } from "@/components/assistant-avatar";
import type { ChannelType } from "@/lib/api/channels";
import { useLocale, useT } from "@/lib/i18n/client";
import { cn } from "@/lib/utils";
import { reactionGlyph } from "./channel-settings-controls";

export function ChannelMessagePreview({
  kind,
  layout = "direct",
  mentioned = false,
  reaction,
  reactionFormat = "emoji",
  replies = true,
  assistantName,
}: {
  kind: ChannelType | "whatsappBusiness";
  layout?: "direct" | "group" | "thread" | "server" | "topic";
  mentioned?: boolean;
  reaction?: string;
  reactionFormat?: "slack" | "emoji";
  replies?: boolean;
  assistantName?: string;
}) {
  const copy = useT().studioPage.channels.config.preview;
  const locale = useLocale();
  const sample = copy[kind];
  const name = assistantName || copy.assistant;
  const isEmail = kind === "email";
  const rightAligned = kind === "telegram" || kind === "whatsapp" || kind === "whatsappBusiness" || kind === "wechat";
  const bubbles = rightAligned || kind === "feishu";
  const title = isEmail ? copy.emailTitle : copy[layout];
  const PreviewIcon = isEmail ? Mail : Eye;
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" });

  return (
    <figure className="my-2 min-w-0 rounded-xl bg-muted/60 p-4 sm:p-5">
      <figcaption className="mb-3 flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <PreviewIcon aria-hidden="true" className="size-4 shrink-0" />
        {title}
      </figcaption>
      <div className={cn("space-y-3", isEmail && "rounded-lg bg-background p-3")}>
        {isEmail && <div className="text-sm font-semibold">{copy.emailSubject}</div>}
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-amber-200 text-emerald-900 dark:bg-amber-900 dark:text-emerald-100">
            <MountainSnow aria-hidden="true" className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="mb-1 flex flex-wrap items-baseline gap-x-2 text-xs font-medium">
              {copy.sender}
              <time className="text-[11px] font-normal text-muted-foreground" dateTime="10:24">
                {time.format(Date.UTC(2020, 0, 1, 10, 24))}
              </time>
            </div>
            <p className={cn("text-sm wrap-break-word", bubbles && "rounded-e-xl rounded-bl-xl border border-border bg-background px-2.5 py-1.5")}>
              {mentioned && (
                <span className="me-1 rounded bg-sky-500/10 px-1 font-medium text-sky-800 dark:text-sky-300">@{copy.assistant}</span>
              )}
              {sample.prompt}
            </p>
            {reaction && replies && (
              <span className="mt-1 inline-block max-w-full rounded-full border border-border bg-background px-2 py-0.5 text-xs wrap-break-word">
                {reactionGlyph(reaction, reactionFormat)} <span className="text-muted-foreground">1</span>
              </span>
            )}
          </div>
        </div>
        {replies ? (
          <div className={cn(
            "flex min-w-0 items-start gap-2.5",
            rightAligned && "flex-row-reverse text-end",
            layout === "thread" && "ms-4 border-s border-border ps-3 sm:ms-5",
          )}>
            <span aria-hidden="true">
              <AssistantAvatar id="channel-example-assistant" name={name} size="sm" />
            </span>
            <div className="min-w-0">
              <div className={cn(
                "mb-1 flex flex-wrap items-baseline gap-x-2 text-xs font-medium wrap-break-word",
                rightAligned && "justify-end",
              )}>
                {name}
                <time className="text-[11px] font-normal text-muted-foreground" dateTime="10:25">
                  {time.format(Date.UTC(2020, 0, 1, 10, 25))}
                </time>
              </div>
              <p className={cn(
                "text-sm wrap-break-word",
                rightAligned && "rounded-s-xl rounded-br-xl px-2.5 py-1.5",
                kind === "telegram" && "bg-sky-500/10",
                rightAligned && kind !== "telegram" && "bg-emerald-500/10",
                kind === "feishu" && "rounded-e-xl rounded-bl-xl bg-sky-500/10 px-2.5 py-1.5",
              )}>
                {sample.reply}
              </p>
            </div>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{copy.noReply}</p>
        )}
      </div>
    </figure>
  );
}

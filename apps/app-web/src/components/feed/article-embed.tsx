"use client";

/** Validated provider frames with a portable source link. [COMP:app-web/feed-composition-editor] */
import { useT } from '@/lib/i18n/client';

type Provider = 'LinkedIn' | 'YouTube' | 'Vimeo' | 'Spotify';
type ArticleFrame = { provider: Provider; src: string; href: string };
const frameSizes: Record<Provider, string> = {
  LinkedIn: 'h-[min(30rem,60dvh)]',
  YouTube: 'aspect-video min-h-[200px]',
  Vimeo: 'aspect-video',
  Spotify: 'h-88',
};
const linkedinPost = /^\/(?:embed\/)?feed\/update\/(urn:li:(?:activity|share|ugcPost):\d{1,20})\/?$/;

function resolveArticleFrame(raw: string): ArticleFrame | null {
  let url: URL;
  let path: string;
  try {
    url = new URL(raw);
    path = decodeURIComponent(url.pathname);
  } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname;
  if (host === 'www.linkedin.com' || host === 'linkedin.com') {
    const slugId = /^\/posts\/[^/]+-activity-(\d{1,20})(?:-[\w-]+)?\/?$/.exec(path)?.[1];
    const urn = linkedinPost.exec(path)?.[1] ?? (slugId ? `urn:li:activity:${slugId}` : null);
    return urn ? {
      provider: 'LinkedIn',
      src: `https://www.linkedin.com/embed/feed/update/${urn}?collapsed=1`,
      href: `https://www.linkedin.com/feed/update/${urn}/`,
    } : null;
  }
  if (['www.youtube.com', 'youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtube-nocookie.com'].includes(host)) {
    const videoId = host === 'youtu.be' ? /^\/([\w-]{11})\/?$/.exec(path)?.[1]
      : path === '/watch' && host !== 'www.youtube-nocookie.com' ? url.searchParams.get('v')
        : /^\/(?:embed|shorts|live)\/([\w-]{11})\/?$/.exec(path)?.[1];
    return videoId && /^[\w-]{11}$/.test(videoId) ? {
      provider: 'YouTube',
      src: `https://www.youtube-nocookie.com/embed/${videoId}`,
      href: `https://www.youtube.com/watch?v=${videoId}`,
    } : null;
  }
  if (['vimeo.com', 'www.vimeo.com', 'player.vimeo.com'].includes(host)) {
    const match = host === 'player.vimeo.com' ? /^\/video\/(\d{1,12})\/?$/.exec(path)
      : /^\/(\d{1,12})(?:\/([a-f\d]{10}))?\/?$/i.exec(path);
    const videoId = match?.[1];
    if (!videoId) return null;
    const hash = match?.[2] ?? url.searchParams.get('h');
    const privacyHash = hash && /^[a-f\d]{10}$/i.test(hash) ? hash : null;
    return {
      provider: 'Vimeo',
      src: `https://player.vimeo.com/video/${videoId}?dnt=1${privacyHash ? `&h=${privacyHash}` : ''}`,
      href: `https://vimeo.com/${videoId}${privacyHash ? `/${privacyHash}` : ''}`,
    };
  }
  if (host === 'open.spotify.com') {
    const match = /^\/(?:intl-[a-z-]+\/)?(?:embed\/)?(track|album|artist|playlist|show|episode)\/([a-z\d]{22})\/?$/i.exec(path);
    if (!match) return null;
    const item = `${match[1]!.toLowerCase()}/${match[2]}`;
    return { provider: 'Spotify', src: `https://open.spotify.com/embed/${item}`, href: `https://open.spotify.com/${item}` };
  }
  return null;
}

export function readFeedArticleEmbedInput(text: string): string | null {
  const value = text.trim();
  if (/^https?:\/\//i.test(value)) return value;
  if (value.length > 8_192) return null;
  // Extract only a single iframe's src. Parse as text so even an attribute
  // containing markup can't create a DOM node or trigger a provider request.
  const iframe = /^<iframe\b((?:[^<>"']|"[^"]*"|'[^']*')*)>\s*<\/iframe\s*>$/i.exec(value);
  if (!iframe) return null;
  const attributes = iframe[1]!.trimEnd();
  const attribute = /\s+([\w:.-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gy;
  let src: string | undefined;
  while (attribute.lastIndex < attributes.length) {
    const entry = attribute.exec(attributes);
    if (!entry) return null;
    if (entry[1]!.toLowerCase() !== 'src') continue;
    if (src !== undefined) return null;
    src = entry[2] ?? entry[3] ?? entry[4] ?? '';
  }
  if (!src) return null;
  const url = src.replace(/&amp;/gi, '&');
  const frame = resolveArticleFrame(url);
  if (frame?.provider !== 'LinkedIn' || !new URL(url).pathname.startsWith('/embed/')) return null;
  return frame.href;
}

export function FeedArticleEmbed({ url, active }: { url: string; active: boolean }) {
  const t = useT().feedCollaboration;
  const frame = resolveArticleFrame(url);
  const youtube = frame?.provider === 'YouTube';
  const webOrigin = typeof location !== 'undefined' && /^https?:$/.test(location.protocol);
  const showFrame = frame && active && (!youtube || webOrigin);
  return <>
    {showFrame && <iframe title={t.articleEmbedTitle.replace('{provider}', frame.provider)} src={frame.src}
      loading="lazy" sandbox="allow-scripts allow-same-origin"
      referrerPolicy={youtube ? 'strict-origin-when-cross-origin' : 'no-referrer'}
      allow={frame.provider === 'LinkedIn' ? undefined : 'encrypted-media; fullscreen; picture-in-picture'}
      allowFullScreen={frame.provider !== 'LinkedIn'}
      className={`block w-full rounded-md border border-border ${frameSizes[frame.provider]}`} />}
    <a className={showFrame ? 'mt-2 inline-block min-h-11 break-all py-2 text-sm md:min-h-0 md:py-0' : 'break-all'}
      href={frame?.href ?? url} target="_blank" rel="noopener noreferrer">
      {showFrame ? t.articleEmbedSource.replace('{provider}', frame.provider) : frame?.href ?? url}
    </a>
  </>;
}

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
const media = vi.hoisted(() => ({ url: null as string | null, read: vi.fn() }));
vi.mock('@/lib/use-doc-media', () => ({ useDocMedia: (workspaceId: string, resourceId: string) => { media.read(workspaceId, resourceId); return { url: media.url }; } }));
import { PdfOverlayImage } from '../pdf/overlay-image';
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('PDF image and signature projection', () => {
  it('uses the private media lease and removes image bytes when that lease is purged', async () => {
    const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
    try {
      media.url = 'blob:fictional-qa-image';
      await act(async () => root.render(<PdfOverlayImage workspaceId="workspace" resourceId="private-image" label="Signature" />));
      expect(media.read).toHaveBeenCalledWith('workspace', 'private-image');
      expect(host.querySelector('img')?.getAttribute('src')).toBe(media.url);
      expect(host.querySelector('img')?.getAttribute('alt')).toBe('Signature');
      media.url = null;
      await act(async () => root.render(<PdfOverlayImage workspaceId="workspace" resourceId="private-image" label="Signature" />));
      expect(host.querySelector('img')).toBeNull();
      expect(host.textContent).toBe('Signature');
    } finally { act(() => root.unmount()); host.remove(); media.url = null; }
  });
});

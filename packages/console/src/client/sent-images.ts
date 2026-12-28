// Images sent from this browser tab show as thumbnails that open full size;
// every other file is a name chip.
//
// Safe by construction:
// - Only files picked in this tab, after the server confirmed the send. Nothing is
//   ever loaded from a path or name in a message's text: the text only looks up this store.
// - Raster images only (PNG, JPEG, GIF, WebP), checked by their first bytes, not by name or
//   type; never SVG.
// - Scoped per conversation (seat key) and kept in memory only, as object URLs of the picked
//   files. Nothing is written to storage; a reload, an eviction or leaving the page revokes them.
// - Capped: 24 images per conversation, 64 in all, 20 MiB each.

export type RasterMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export const SENT_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const SENT_IMAGES_PER_CONVERSATION = 24;
export const SENT_IMAGES_TOTAL = 64;

/** The raster format in a file's first bytes, or null (SVG, HTML, anything else). */
export function sniffRaster(bytes: Uint8Array): RasterMime | null {
  const at = (i: number) => bytes[i] ?? -1;
  const ascii = (from: number, text: string) => [...text].every((ch, i) => at(from + i) === ch.charCodeAt(0));
  if (at(0) === 0x89 && ascii(1, "PNG") && at(4) === 0x0d && at(5) === 0x0a && at(6) === 0x1a && at(7) === 0x0a) return "image/png";
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "image/jpeg";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  return null;
}

/** A picked file worth checking: a raster image type by its label, within the size cap. */
export function mayBeRaster(file: { type: string; size: number }): boolean {
  return /^image\/(png|jpeg|gif|webp)$/i.test(file.type) && file.size > 0 && file.size <= SENT_IMAGE_MAX_BYTES;
}

export type SentImage = { name: string; size: number; mime: RasterMime; url: string };

type UrlApi = { create(blob: Blob): string; revoke(url: string): void };
const browserUrls: UrlApi = {
  create: blob => URL.createObjectURL(blob),
  revoke: url => URL.revokeObjectURL(url),
};

const entryKey = (name: string, size: number) => name + "\u0000" + size;

/** The images this tab sent, per conversation, in memory only. */
export function createSentImageStore(urls: UrlApi = browserUrls) {
  const byConversation = new Map<string, Map<string, SentImage>>();
  // Oldest first, for the overall cap.
  const order: { conversation: string; key: string }[] = [];

  const drop = (conversation: string, key: string) => {
    const images = byConversation.get(conversation);
    const image = images?.get(key);
    if (!images || !image) return;
    urls.revoke(image.url);
    images.delete(key);
    if (!images.size) byConversation.delete(conversation);
    const index = order.findIndex(o => o.conversation === conversation && o.key === key);
    if (index >= 0) order.splice(index, 1);
  };

  return {
    /**
     * Keep a confirmed image: `name` and `size` are what the server confirmed (the names the CLI
     * lists in the message), `blob` the picked file, `mime` its sniffed format.
     */
    add(conversation: string, name: string, size: number, blob: Blob, mime: RasterMime): SentImage {
      const key = entryKey(name, size);
      drop(conversation, key);
      const image: SentImage = { name, size, mime, url: urls.create(blob.type === mime ? blob : blob.slice(0, blob.size, mime)) };
      const images = byConversation.get(conversation) ?? new Map<string, SentImage>();
      images.set(key, image);
      byConversation.set(conversation, images);
      order.push({ conversation, key });
      while (images.size > SENT_IMAGES_PER_CONVERSATION) {
        const oldest = order.find(o => o.conversation === conversation);
        if (!oldest) break;
        drop(oldest.conversation, oldest.key);
      }
      while (order.length > SENT_IMAGES_TOTAL) drop(order[0]!.conversation, order[0]!.key);
      return image;
    },
    /** The image sent in this conversation under that name and size, if this tab still has it. */
    get(conversation: string, name: string, size: number): SentImage | null {
      return byConversation.get(conversation)?.get(entryKey(name, size)) ?? null;
    },
    /** Revoke one conversation's images. */
    release(conversation: string) {
      for (const key of [...(byConversation.get(conversation)?.keys() ?? [])]) drop(conversation, key);
    },
    /** Revoke everything (the page is going away). */
    releaseAll() {
      for (const { conversation, key } of [...order]) drop(conversation, key);
    },
    get size() {
      return order.length;
    },
  };
}

export type SentImageStore = ReturnType<typeof createSentImageStore>;

/**
 * Which picked files the server's confirmation covers, as images worth keeping. team1 may rename
 * a file (safe names), so a confirmed entry pairs with the picked file at the same position when
 * the sizes agree; any doubt and the file is not kept.
 */
export function pairConfirmed<F extends { size: number }>(
  picked: readonly F[],
  confirmed: readonly { name: string; size: number }[],
): { file: F; name: string; size: number }[] {
  if (picked.length !== confirmed.length) return [];
  return picked.flatMap((file, i) => {
    const entry = confirmed[i]!;
    return entry.size === file.size && entry.name ? [{ file, name: entry.name, size: entry.size }] : [];
  });
}

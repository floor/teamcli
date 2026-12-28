// Sent image thumbnails: synthetic bytes and a fake URL API only
// (no uploads, no files on disk, no real object URLs).
import { describe, expect, test } from "bun:test";
import {
  createSentImageStore,
  mayBeRaster,
  pairConfirmed,
  SENT_IMAGES_PER_CONVERSATION,
  SENT_IMAGES_TOTAL,
  sniffRaster,
} from "../src/client/sent-images";
import { buildConversation, splitAttachments } from "../src/client/chat";

const bytes = (...values: (number | string)[]) =>
  new Uint8Array(values.flatMap(v => (typeof v === "string" ? [...v].map(c => c.charCodeAt(0)) : [v])));

function fakeUrls() {
  const live = new Set<string>();
  let n = 0;
  return {
    live,
    api: {
      create: () => { const url = "blob:test/" + n++; live.add(url); return url; },
      revoke: (url: string) => { live.delete(url); },
    },
  };
}

describe("sniffRaster: the first bytes decide, never the name or type", () => {
  test("raster formats", () => {
    expect(sniffRaster(bytes(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a, 0, 0))).toBe("image/png");
    expect(sniffRaster(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(sniffRaster(bytes("GIF89a", 1, 0))).toBe("image/gif");
    expect(sniffRaster(bytes("GIF87a"))).toBe("image/gif");
    expect(sniffRaster(bytes("RIFF", 0, 0, 0, 0, "WEBP", "VP8 "))).toBe("image/webp");
  });

  test("SVG, HTML, truncated and other bytes are not images", () => {
    expect(sniffRaster(bytes('<svg xmlns="http://www.w3.org/2000/svg">'))).toBeNull();
    expect(sniffRaster(bytes("<html><script>"))).toBeNull();
    expect(sniffRaster(bytes(0x89, "PN"))).toBeNull();
    expect(sniffRaster(bytes("RIFF", 0, 0, 0, 0, "WAVE"))).toBeNull();
    expect(sniffRaster(new Uint8Array())).toBeNull();
  });

  test("mayBeRaster: raster labels within the cap only", () => {
    expect(mayBeRaster({ type: "image/png", size: 10 })).toBe(true);
    expect(mayBeRaster({ type: "image/svg+xml", size: 10 })).toBe(false);
    expect(mayBeRaster({ type: "text/plain", size: 10 })).toBe(false);
    expect(mayBeRaster({ type: "image/png", size: 0 })).toBe(false);
    expect(mayBeRaster({ type: "image/png", size: 21 * 1024 * 1024 })).toBe(false);
  });
});

describe("pairConfirmed: only what the server confirmed, by position and size", () => {
  test("renamed by team1, same size", () => {
    const picked = [{ size: 10, id: "a" }, { size: 20, id: "b" }];
    expect(pairConfirmed(picked, [{ name: "a.png", size: 10 }, { name: "b-1.png", size: 20 }]).map(p => [p.file.id, p.name]))
      .toEqual([["a", "a.png"], ["b", "b-1.png"]]);
  });
  test("a size that disagrees, or a count that differs, keeps nothing doubtful", () => {
    expect(pairConfirmed([{ size: 10 }], [{ name: "a.png", size: 11 }])).toEqual([]);
    expect(pairConfirmed([{ size: 10 }, { size: 20 }], [{ name: "a.png", size: 10 }])).toEqual([]);
  });
});

describe("the store: per conversation, in memory, capped, released", () => {
  const blob = new Blob([bytes(0x89, "PNG")], { type: "image/png" });

  test("scoped per conversation", () => {
    const urls = fakeUrls();
    const store = createSentImageStore(urls.api);
    store.add("local:a@t", "shot.png", 3, blob, "image/png");
    expect(store.get("local:a@t", "shot.png", 3)?.url).toBe("blob:test/0");
    expect(store.get("local:b@t", "shot.png", 3)).toBeNull();
    expect(store.get("local:a@t", "shot.png", 4)).toBeNull();
  });

  test("the same name and size again replaces (and revokes) the old one", () => {
    const urls = fakeUrls();
    const store = createSentImageStore(urls.api);
    store.add("c", "x.png", 3, blob, "image/png");
    store.add("c", "x.png", 3, blob, "image/png");
    expect(urls.live.size).toBe(1);
    expect(store.size).toBe(1);
  });

  test("caps evict the oldest and revoke its URL", () => {
    const urls = fakeUrls();
    const store = createSentImageStore(urls.api);
    for (let i = 0; i < SENT_IMAGES_PER_CONVERSATION + 2; i++) store.add("c", "i" + i + ".png", 3, blob, "image/png");
    expect(store.size).toBe(SENT_IMAGES_PER_CONVERSATION);
    expect(store.get("c", "i0.png", 3)).toBeNull();
    expect(store.get("c", "i" + (SENT_IMAGES_PER_CONVERSATION + 1) + ".png", 3)).not.toBeNull();
    expect(urls.live.size).toBe(SENT_IMAGES_PER_CONVERSATION);
    for (let c = 0; c < 5; c++) for (let i = 0; i < 20; i++) store.add("k" + c, "i" + i + ".png", 3, blob, "image/png");
    expect(store.size).toBe(SENT_IMAGES_TOTAL);
    expect(urls.live.size).toBe(SENT_IMAGES_TOTAL);
  });

  test("release and releaseAll revoke everything", () => {
    const urls = fakeUrls();
    const store = createSentImageStore(urls.api);
    store.add("a", "1.png", 3, blob, "image/png");
    store.add("b", "2.png", 3, blob, "image/png");
    store.release("a");
    expect(store.get("a", "1.png", 3)).toBeNull();
    expect(urls.live.size).toBe(1);
    store.releaseAll();
    expect(store.size).toBe(0);
    expect(urls.live.size).toBe(0);
  });
});

describe("the bubble's file list", () => {
  const seat = { seat: "worker-1", team: "beta-core", machine: "local" };
  const inbox = (text: string) => [{
    machine: "local",
    team: "beta-core",
    owner: { needsAction: [], unreadNotice: [], answered: [], handled: [] },
    seats: [{ seat: "worker-1", address: "worker-1@beta-core", groups: { needsAction: [], unreadNotice: [], answered: [], handled: [
      { id: "m1", kind: "owner", text, at: "2026-12-28T20:00:00Z" },
    ] } }],
  }] as never;

  test("a confirmed local send carries its names and sizes until team1's copy arrives", () => {
    const items = buildConversation({
      seat,
      entries: [],
      inboxTeams: [],
      localSends: [{ text: "look", at: "2026-12-28T20:00:00Z", notice: "Message sent", attachments: [{ name: "shot.png", size: 42 }] }],
    });
    const message = items.find(i => i.type === "message");
    expect(message && message.type === "message" ? message.attachments : null).toEqual([{ name: "shot.png", size: 42 }]);
  });

  test("team1's copy (with its Attachments list) replaces the local send, no duplicate", () => {
    const text = "look\n\nAttachments:\n- shot.png (42 bytes): /tmp/x/shot.png";
    const items = buildConversation({
      seat,
      entries: [],
      inboxTeams: inbox(text),
      localSends: [{ text: "look", at: "2026-12-28T20:00:01Z", notice: "Message sent", attachments: [{ name: "shot.png", size: 42 }] }],
    });
    const owners = items.filter(i => i.type === "message" && i.role === "owner");
    expect(owners.length).toBe(1);
    expect(splitAttachments(owners[0]!.text).files).toEqual([{ name: "shot.png", size: 42 }]);
  });
});

import { describe, expect, it } from "vitest";
import { normalizeInstagramMessage } from "./dm.js";

describe("instagram message normalization", () => {
  it("reads a text message and marks the account's own messages", () => {
    const node = {
      message_id: "mid.1",
      thread_fbid: "1000000000000001",
      timestamp_ms: "1798379200996",
      content_type: "TEXT",
      text_body: "hello",
      sender_fbid: "42",
      sender: { user_dict: { username: "someone" } },
    };
    expect(normalizeInstagramMessage(node, "7")).toMatchObject({
      id: "mid.1",
      threadId: "1000000000000001",
      timestampMs: 1798379200996,
      kind: "text",
      text: "hello",
      senderFbid: "42",
      senderUsername: "someone",
      isFromMe: false,
    });
    expect(normalizeInstagramMessage(node, "42").isFromMe).toBe(true);
  });

  it("classifies shared reels and photo attachments", () => {
    const reel = normalizeInstagramMessage(
      {
        message_id: "mid.2",
        content_type: "MESSAGE_INLINE_SHARE",
        content: { xma: { target_url: "https://www.instagram.com/reel/Cabc123/?x=1", header_title_text: "author" } },
      },
      undefined,
      "555555",
    );
    expect(reel.kind).toBe("reel");
    expect(reel.share).toMatchObject({ shortcode: "Cabc123", author: "author" });
    expect(reel.threadId).toBe("555555");

    const photo = normalizeInstagramMessage(
      { message_id: "mid.3", content_type: "IMAGES", content: { attachments: [{ attachment_cdn_url: "https://cdn.example/x.jpg" }] } },
      undefined,
    );
    expect(photo.kind).toBe("image");
    expect(photo.attachments).toEqual([{ type: undefined, url: "https://cdn.example/x.jpg", previewUrl: undefined }]);
  });
});

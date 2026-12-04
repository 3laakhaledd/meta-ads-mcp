import test from "node:test";
import assert from "node:assert/strict";
import { registerOrganicPublishingPlusTools, parseScheduleTime, plusGraphRequest,
  instagramCarouselSchema } from "../src/tools/organic-publishing-plus.js";

process.env.META_ADS_ACCESS_TOKEN = "test-only-system-token";
const NOW = Date.parse("2026-12-04T09:00:00Z");
function harness(replies: Record<string, any>[] = [], clock: () => number = () => NOW) {
  const tools: Record<string, (a: any) => Promise<any>> = {};
  const calls: any[] = [];
  const uploads: any[] = [];
  registerOrganicPublishingPlusTools({ tool(name, _d, _s, handler) { tools[name] = handler; } },
    async (...args) => {
      calls.push(args);
      const reply = replies.shift();
      if (!reply) throw new Error("Unexpected network call");
      if (reply.fail) throw new Error("secret-token must never appear");
      return reply;
    }, clock, {
      uploadVideo: async (...args: any[]) => { uploads.push(args); },
      loadCover: async () => new Uint8Array([255, 216, 255, 1]),
      uploadCover: async (...args: any[]) => { uploads.push(["cover", ...args]); },
      sleep: async () => {},
    });
  const run = async (name: string, a: any) => {
    const response = await tools[name](a);
    return { error: response.isError === true, ...JSON.parse(response.content[0].text) };
  };
  return { tools, calls, uploads, run };
}
async function approved(h: ReturnType<typeof harness>, name: string, a: any) {
  const preview = await h.run(name, a);
  assert.equal(preview.status, "confirmation_required");
  return { ...a, approval_token: preview.approval_token, confidence: "approved" };
}
const page = { id: "123", access_token: "page-token" };
const img = (n: number) => ({ media_type: "IMAGE", media_url: `https://cdn.example.org/${n}.jpg` });

test("all 30 publishing-plus tools register", () => {
  assert.equal(Object.keys(harness().tools).length, 30);
});
test("schedule time accepts unix and zoned ISO, rejects naive, too soon and too far", () => {
  const ok = NOW / 1000 + 3600;
  assert.equal(parseScheduleTime(ok, NOW), ok);
  assert.equal(parseScheduleTime("2026-12-04T13:00:00+03:00", NOW), ok);
  assert.equal(parseScheduleTime("2026-12-04T13:00:00", NOW), "schedule_time_needs_timezone");
  assert.equal(parseScheduleTime(NOW / 1000 + 60, NOW), "schedule_time_too_soon");
  assert.equal(parseScheduleTime(NOW / 1000 + 31 * 86400, NOW), "schedule_time_too_far");
});
test("previews make zero Meta calls", async () => {
  const h = harness();
  await h.run("publish_instagram_carousel", { ig_account_id: "456", items: [img(1), img(2)], caption: "Hi" });
  await h.run("publish_instagram_story", { ig_account_id: "456", media_type: "IMAGE", media_url: "https://cdn.example.org/s.jpg" });
  await h.run("publish_facebook_multi_photo_post", { page_id: "123", photo_urls: ["https://cdn.example.org/1.jpg", "https://cdn.example.org/2.jpg"] });
  await h.run("schedule_facebook_post", { page_id: "123", message: "Later", scheduled_publish_time: "2026-12-05T18:00:00+03:00" });
  await h.run("schedule_facebook_reel", { page_id: "123", video_url: "https://cdn.example.org/r.mp4", scheduled_publish_time: NOW / 1000 + 7200 });
  assert.equal(h.calls.length, 0);
});
test("image carousel creates children, parent, then publishes once", async () => {
  const h = harness([{ id: "11" }, { id: "12" }, { status_code: "FINISHED" }, { status_code: "FINISHED" },
    { id: "20" }, { status_code: "FINISHED" }, { id: "999" }]);
  const a = { ig_account_id: "456", items: [{ ...img(1), alt_text: "A" }, img(2)], caption: "Two photos #SPEN",
    collaborators: ["spen.app"] };
  const r = await h.run("publish_instagram_carousel", await approved(h, "publish_instagram_carousel", a));
  assert.equal(r.status, "published");
  assert.equal(r.id, "999");
  assert.equal(h.calls[0][2].is_carousel_item, "true");
  assert.equal(h.calls[0][2].alt_text, "A");
  assert.equal(h.calls[4][2].media_type, "CAROUSEL");
  assert.equal(h.calls[4][2].children, "11,12");
  assert.equal(h.calls[4][2].collaborators, '["spen.app"]');
  assert.deepEqual(h.calls[6].slice(0, 2), ["POST", "/456/media_publish"]);
});
test("processing video carousel returns a draft and resumes only after fresh approval", async () => {
  const h = harness([{ id: "11" }, { id: "12" },
    ...Array(4).fill(0).flatMap(() => [{ status_code: "FINISHED" }, { status_code: "IN_PROGRESS" }]),
    { status_code: "FINISHED" }, { status_code: "FINISHED" }, { id: "20" }, { status_code: "FINISHED" }, { id: "999" }]);
  const a = { ig_account_id: "456", items: [img(1), { media_type: "VIDEO", media_url: "https://cdn.example.org/v.mp4" }] };
  const first = await h.run("publish_instagram_carousel", await approved(h, "publish_instagram_carousel", a));
  assert.equal(first.status, "carousel_items_processing");
  assert.equal(first.draft_id, "11");
  const before = h.calls.length;
  const resume = await approved(h, "publish_instagram_draft", { ig_account_id: "456", draft_id: "11" });
  assert.equal(h.calls.length, before);
  assert.equal((await h.run("publish_instagram_draft", resume)).status, "published");
  assert.equal(h.calls.filter(c => c[2]?.media_type === "CAROUSEL").length, 1);
  assert.equal((await h.run("publish_instagram_draft", resume)).error, true);
});
test("carousel schema rejects 1 or 11 items and too many hashtags", () => {
  assert.equal(instagramCarouselSchema.safeParse({ ig_account_id: "456", items: [img(1)] }).success, false);
  assert.equal(instagramCarouselSchema.safeParse({ ig_account_id: "456", items: Array(11).fill(img(1)) }).success, false);
  assert.equal(instagramCarouselSchema.safeParse({ ig_account_id: "456", items: [img(1), img(2)],
    caption: Array(31).fill(0).map((_, i) => `#t${i}`).join(" ") }).success, false);
});
test("Instagram story uses STORIES media type", async () => {
  const h = harness([{ id: "30" }, { status_code: "FINISHED" }, { id: "31" }]);
  const r = await h.run("publish_instagram_story", await approved(h, "publish_instagram_story",
    { ig_account_id: "456", media_type: "VIDEO", media_url: "https://cdn.example.org/s.mp4" }));
  assert.equal(r.status, "published");
  assert.equal(h.calls[0][2].media_type, "STORIES");
  assert.equal(h.calls[0][2].video_url, "https://cdn.example.org/s.mp4");
});
test("scheduled Facebook multi-photo post uploads temporary photos and attaches them", async () => {
  const h = harness([page, { id: "1" }, { id: "2" }, { id: "123_77" }]);
  const a = { page_id: "123", message: "Soon", photo_urls: ["https://cdn.example.org/1.jpg", "https://cdn.example.org/2.jpg"],
    scheduled_publish_time: "2026-12-05T18:00:00+03:00" };
  const r = await h.run("schedule_facebook_post", await approved(h, "schedule_facebook_post", a));
  assert.equal(r.status, "scheduled");
  assert.equal(r.post_id, "123_77");
  assert.equal(h.calls[1][2].temporary, "true");
  assert.equal(h.calls[3][2]["attached_media[1]"], '{"media_fbid":"2"}');
  assert.equal(h.calls[3][2].published, "false");
  assert.equal(h.calls[3][2].scheduled_publish_time, String(Date.parse("2026-12-05T15:00:00Z") / 1000));
  assert.equal(h.calls[3][3], "page-token");
});
test("cancel refuses published posts and posts from other Pages", async () => {
  const h = harness([page, { id: "123_5", is_published: true }]);
  assert.equal((await h.run("cancel_facebook_scheduled_post", { page_id: "123", post_id: "123_5" })).failure_code, "post_is_not_scheduled");
  const g = harness([page]);
  assert.equal((await g.run("delete_facebook_post", { page_id: "123", post_id: "999_5" })).failure_code, "post_not_on_page");
});
test("delete reads target, previews, then deletes once", async () => {
  const target = { id: "123_5", message: "Old", is_published: true };
  const h = harness([page, target, page, target, { success: true }]);
  const a = await approved(h, "delete_facebook_post", { page_id: "123", post_id: "123_5" });
  const r = await h.run("delete_facebook_post", a);
  assert.equal(r.status, "deleted");
  assert.deepEqual(h.calls[4].slice(0, 2), ["DELETE", "/123_5"]);
});
test("changed target between preview and approval cannot delete", async () => {
  const h = harness([page, { id: "123_5", message: "Old" }, page, { id: "123_5", message: "Edited" }]);
  const a = await approved(h, "delete_facebook_post", { page_id: "123", post_id: "123_5" });
  assert.equal((await h.run("delete_facebook_post", a)).failure_code, "approval_content_mismatch");
  assert.equal(h.calls.filter(c => c[0] === "DELETE").length, 0);
});
test("Instagram comment requires media owned by the account", async () => {
  const h = harness([{ id: "456", username: "spen.app" }, { id: "77", username: "someone.else" }]);
  assert.equal((await h.run("post_instagram_comment", { ig_account_id: "456", media_id: "77", message: "Hi" })).failure_code,
    "media_not_owned_by_account");
});
test("scheduled Reel uploads, applies cover and finishes as SCHEDULED", async () => {
  const when = NOW / 1000 + 7200;
  const h = harness([page, { video_id: "88", upload_url: "https://rupload.facebook.com/video-upload/v26.0/88" },
    { status: { uploading_phase: { status: "complete" }, publishing_phase: { status: "not_started" } } }, { success: true }]);
  const a = { page_id: "123", video_url: "https://cdn.example.org/r.mp4", description: "Reel",
    cover_url: "https://cdn.example.org/c.jpg", scheduled_publish_time: when };
  const r = await h.run("schedule_facebook_reel", await approved(h, "schedule_facebook_reel", a));
  assert.equal(r.status, "reel_scheduled");
  assert.equal(h.uploads.length, 2);
  assert.equal(h.calls[3][2].video_state, "SCHEDULED");
  assert.equal(h.calls[3][2].scheduled_publish_time, String(when));
});
test("pending video upload is finished later on the same video only", async () => {
  const h = harness([page, { video_id: "88", upload_url: "https://rupload.facebook.com/video-upload/v26.0/88" },
    { status: { uploading_phase: { status: "in_progress" } } },
    page, { status: { uploading_phase: { status: "complete" }, publishing_phase: { status: "not_started" } } },
    { success: true, post_id: "123_9" }]);
  const a = { page_id: "123", video_url: "https://cdn.example.org/s.mp4" };
  assert.equal((await h.run("publish_facebook_video_story", await approved(h, "publish_facebook_video_story", a))).status, "upload_pending");
  assert.equal((await h.run("finish_facebook_video_upload", { page_id: "999", video_id: "88" })).error, true);
  const f = await approved(h, "finish_facebook_video_upload", { page_id: "123", video_id: "88" });
  const r = await h.run("finish_facebook_video_upload", f);
  assert.equal(r.status, "story_submitted");
  assert.equal(h.uploads.length, 1);
});
test("ambiguous failures never retry and never leak secrets", async () => {
  const h = harness([page, { fail: true }]);
  const a = await approved(h, "publish_facebook_multi_photo_post",
    { page_id: "123", photo_urls: ["https://cdn.example.org/1.jpg", "https://cdn.example.org/2.jpg"] });
  const r = await h.run("publish_facebook_multi_photo_post", a);
  assert.equal(r.status, "not_confirmed");
  assert.ok(!JSON.stringify(r).includes("secret-token"));
  await h.run("publish_facebook_multi_photo_post", a);
  assert.equal(h.calls.length, 2);
});
test("Graph transport accepts Page post IDs, keeps tokens out of URLs, rejects traversal", async () => {
  const original = globalThis.fetch;
  const calls: any[] = [];
  globalThis.fetch = async (url: any, init: any) => { calls.push([String(url), init]); return new Response('{"success":true}', { status: 200 }); };
  try {
    await plusGraphRequest("POST", "/123_456", { message: "x" }, "private-token");
    await plusGraphRequest("GET", "/123/scheduled_posts", { fields: "id" }, "private-token");
    assert.ok(calls.every(c => !c[0].includes("private-token")));
    await assert.rejects(() => plusGraphRequest("GET", "/me/../../evil"));
    assert.equal(calls.length, 2);
  } finally { globalThis.fetch = original; }
});

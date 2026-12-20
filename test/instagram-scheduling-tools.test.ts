import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryPublishingState } from "../src/tools/organic-publishing.js";
import { createMemoryScheduleStore } from "../src/services/ig-scheduler.js";
import { registerInstagramSchedulingTools } from "../src/tools/instagram-scheduling.js";

const NOW = 1_800_000_000_000;
function harness() {
  const tools: any = {}, calls: any[] = [];
  const store = createMemoryScheduleStore();
  registerInstagramSchedulingTools({ tool(n: string, _d: any, _s: any, h: any) { tools[n] = h; } }, {
    store, approvals: createMemoryPublishingState().pending, now: () => NOW,
    request: async (method: string, path: string, params: any = {}) => {
      calls.push([method, path, params]);
      if (method !== "GET") throw new Error("writes are not allowed in tool calls");
      return { id: "456", username: "spen.app" };
    },
  });
  const run = async (n: string, a: any) => { const r = await tools[n](a); return { error: !!r.isError, ...JSON.parse(r.content[0].text) }; };
  return { run, calls, store };
}
const post = { ig_account_id: "456", post_type: "IMAGE", media_url: "https://cdn.example.org/a.jpg",
  caption: "Together we grow.", scheduled_publish_time: "2027-01-16T11:00:00+03:00" };

test("schedule previews with zero writes, then stores one job bound to the approved time", async () => {
  const h = harness();
  const p = await h.run("schedule_instagram_post", post);
  assert.equal(p.status, "confirmation_required"); assert.equal(p.preview.ig_username, "spen.app");
  assert.equal(h.store.list().length, 0);
  const moved = await h.run("schedule_instagram_post", { ...post, scheduled_publish_time: "2027-01-16T12:00:00+03:00",
    approval_token: p.approval_token, confidence: "approved" });
  assert.equal(moved.failure_code, "approval_content_mismatch"); assert.equal(h.store.list().length, 0);
  const p2 = await h.run("schedule_instagram_post", post);
  const ok = await h.run("schedule_instagram_post", { ...post, approval_token: p2.approval_token, confidence: "approved" });
  assert.equal(ok.status, "scheduled"); assert.equal(ok.publish_utc, "2027-01-16T08:00:00.000Z");
  assert.equal(h.store.list().length, 1); assert.ok(h.calls.every(c => c[0] === "GET"));
  const replay = await h.run("schedule_instagram_post", { ...post, approval_token: p2.approval_token, confidence: "approved" });
  assert.equal(replay.error, true); assert.equal(h.store.list().length, 1);
});

test("validation rejects mismatched options and short-lived uploads too far ahead", async () => {
  const h = harness();
  assert.equal((await h.run("schedule_instagram_post", { ...post, cover_url: "https://cdn.example.org/c.jpg" })).failure_code, "reels_only_option_on_image");
  assert.equal((await h.run("schedule_instagram_post", { ...post, upload_now: true })).failure_code, "upload_now_needs_publish_within_23h");
  assert.equal((await h.run("schedule_instagram_post", { ...post, scheduled_publish_time: "2027-01-16T11:00:00" })).failure_code, "schedule_time_needs_timezone");
  assert.equal(h.calls.length, 0);
});

test("cancel and reschedule need their own approval", async () => {
  const h = harness();
  const p = await h.run("schedule_instagram_post", post);
  const job = await h.run("schedule_instagram_post", { ...post, approval_token: p.approval_token, confidence: "approved" });
  const r = await h.run("reschedule_instagram_post", { job_id: job.job_id, scheduled_publish_time: "2027-01-17T11:00:00+03:00" });
  assert.equal(r.status, "confirmation_required");
  const done = await h.run("reschedule_instagram_post", { job_id: job.job_id, scheduled_publish_time: "2027-01-17T11:00:00+03:00",
    approval_token: r.approval_token, confidence: "approved" });
  assert.equal(done.publish_utc, "2027-01-17T08:00:00.000Z");
  const c = await h.run("cancel_instagram_scheduled_post", { job_id: job.job_id });
  const cancelled = await h.run("cancel_instagram_scheduled_post", { job_id: job.job_id, approval_token: c.approval_token, confidence: "approved" });
  assert.equal(cancelled.state, "cancelled");
  const list = await h.run("list_instagram_scheduled_posts", { include_finished: true });
  assert.equal(list.active.length, 0); assert.equal(list.finished.length, 1);
});

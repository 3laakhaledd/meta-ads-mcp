import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileScheduleStore, createMemoryScheduleStore, newJobId, parsePublishTime, runSchedulerTick } from "../src/services/ig-scheduler.js";

const T = 1_800_000_000; // publish time (unix seconds)
function job(over: any = {}) {
  return { id: newJobId(), ig_account_id: "456", ig_username: "spen.app",
    content: { post_type: "IMAGE", media_url: "https://cdn.example.org/a.jpg", caption: "Together we grow." },
    publish_at: T, prepare_at: T - 900, created_at: T - 86400, updated_at: T - 86400, state: "scheduled",
    prep_attempts: 0, history: [], ...over };
}
function graph(replies: any[]) {
  const calls: any[] = [];
  const request = async (method: string, path: string, params: any = {}) => {
    calls.push([method, path, params]);
    const r = replies.shift();
    if (!r) throw Object.assign(new Error("unexpected"), { stage: "test", code: "unexpected_call" });
    if (r.throw) throw Object.assign(new Error("x"), r.throw);
    return r;
  };
  return { request, calls };
}
const at = (s: number) => s * 1000;

test("publish time parsing enforces timezone and window", () => {
  const now = at(T - 3600);
  assert.equal(parsePublishTime("2027-01-01T10:00:00", now), "schedule_time_needs_timezone");
  assert.equal(parsePublishTime(T - 3600 + 60, now), "schedule_time_too_soon");
  assert.equal(parsePublishTime(T + 40 * 86400, now), "schedule_time_too_far");
  assert.equal(parsePublishTime(T, now), T);
  assert.equal(parsePublishTime(new Date(at(T)).toISOString(), now), T);
});

test("nothing happens before the upload window", async () => {
  const store = createMemoryScheduleStore(); const j = job(); store.put(j as any);
  const g = graph([]);
  await runSchedulerTick(store, g.request as any, at(T - 2000));
  assert.equal(g.calls.length, 0); assert.equal(store.get(j.id)!.state, "scheduled");
  assert.ok(store.lastHeartbeat());
});

test("image job uploads in the window, waits, then publishes exactly once at go-time", async () => {
  const store = createMemoryScheduleStore(); const j = job(); store.put(j as any);
  const g = graph([{ id: "900" }, { status_code: "FINISHED" }]);
  await runSchedulerTick(store, g.request as any, at(T - 600));
  assert.equal(store.get(j.id)!.state, "ready");
  assert.deepEqual(g.calls[0], ["POST", "/456/media", { caption: "Together we grow.", image_url: "https://cdn.example.org/a.jpg" }]);
  const g2 = graph([{ status_code: "FINISHED" }, { data: [{ quota_usage: 3, config: { quota_total: 100 } }] }, { id: "777" }, { id: "777", permalink: "https://instagram.com/p/x" }]);
  await runSchedulerTick(store, g2.request as any, at(T + 30));
  const done = store.get(j.id)!;
  assert.equal(done.state, "published"); assert.equal(done.media_id, "777"); assert.equal(done.permalink, "https://instagram.com/p/x");
  assert.deepEqual(g2.calls[2], ["POST", "/456/media_publish", { creation_id: "900" }]);
  const g3 = graph([]); await runSchedulerTick(store, g3.request as any, at(T + 90));
  assert.equal(g3.calls.length, 0);
});

test("reel still processing keeps waiting, then times out without publishing", async () => {
  const store = createMemoryScheduleStore();
  const j = job({ content: { post_type: "REELS", media_url: "https://cdn.example.org/r.mp4", caption: "", share_to_feed: true, cover_url: "https://cdn.example.org/c.jpg" } });
  store.put(j as any);
  const g = graph([{ id: "901" }, { status_code: "IN_PROGRESS" }]);
  await runSchedulerTick(store, g.request as any, at(T - 800));
  assert.equal(g.calls[0][2].media_type, "REELS"); assert.equal(g.calls[0][2].cover_url, "https://cdn.example.org/c.jpg");
  assert.equal(store.get(j.id)!.state, "processing");
  const g2 = graph([{ status_code: "IN_PROGRESS" }]);
  await runSchedulerTick(store, g2.request as any, at(T + 3700));
  assert.equal(store.get(j.id)!.state, "failed"); assert.equal(store.get(j.id)!.failure!.code, "processing_timeout");
});

test("carousel creates children, then parent after all finish", async () => {
  const store = createMemoryScheduleStore();
  const j = job({ content: { post_type: "CAROUSEL", caption: "c", items: [
    { media_type: "IMAGE", media_url: "https://cdn.example.org/1.jpg", alt_text: "one" },
    { media_type: "VIDEO", media_url: "https://cdn.example.org/2.mp4" }] } });
  store.put(j as any);
  const g = graph([{ id: "11" }, { id: "12" }, { status_code: "FINISHED" }, { status_code: "IN_PROGRESS" }]);
  await runSchedulerTick(store, g.request as any, at(T - 900));
  assert.equal(store.get(j.id)!.state, "children_processing");
  assert.equal(g.calls[1][2].media_type, "VIDEO"); assert.equal(g.calls[0][2].is_carousel_item, "true");
  const g2 = graph([{ status_code: "FINISHED" }, { status_code: "FINISHED" }, { id: "13" }, { status_code: "FINISHED" }]);
  await runSchedulerTick(store, g2.request as any, at(T - 500));
  assert.equal(g2.calls[2][2].children, "11,12"); assert.equal(store.get(j.id)!.state, "ready");
});

test("ambiguous publish is never retried", async () => {
  const store = createMemoryScheduleStore(); const j = job({ state: "ready", creation_id: "900" }); store.put(j as any);
  const g = graph([{ status_code: "FINISHED" }, { throw: { code: "x" } }, { throw: { stage: "meta_graph", code: "transport_or_response_failed" } }]);
  await runSchedulerTick(store, g.request as any, at(T + 5));
  assert.equal(store.get(j.id)!.state, "needs_reconciliation");
  const g2 = graph([]); await runSchedulerTick(store, g2.request as any, at(T + 65));
  assert.equal(g2.calls.length, 0);
});

test("clean Meta rejection marks failed; interrupted publish needs reconciliation", async () => {
  const store = createMemoryScheduleStore();
  const a = job({ state: "ready", creation_id: "900" }); store.put(a as any);
  const g = graph([{ status_code: "FINISHED" }, { data: [] }, { throw: { stage: "meta_graph", code: "meta_rejected", meta_code: 9, http_status: 400 } }]);
  await runSchedulerTick(store, g.request as any, at(T + 5));
  assert.equal(store.get(a.id)!.state, "failed"); assert.equal(store.get(a.id)!.failure!.meta_code, 9);
  const b = job({ state: "publishing", creation_id: "901" }); store.put(b as any);
  const g2 = graph([]); await runSchedulerTick(store, g2.request as any, at(T + 5));
  assert.equal(store.get(b.id)!.state, "needs_reconciliation"); assert.equal(g2.calls.length, 0);
});

test("worker down past the grace window marks missed instead of posting late", async () => {
  const store = createMemoryScheduleStore();
  const a = job(); const b = job({ state: "ready", creation_id: "900" }); store.put(a as any); store.put(b as any);
  const g = graph([]); await runSchedulerTick(store, g.request as any, at(T + 4000));
  assert.equal(store.get(a.id)!.state, "missed"); assert.equal(store.get(b.id)!.state, "missed"); assert.equal(g.calls.length, 0);
});

test("daily quota reached blocks the publish", async () => {
  const store = createMemoryScheduleStore(); const j = job({ state: "ready", creation_id: "900" }); store.put(j as any);
  const g = graph([{ status_code: "FINISHED" }, { data: [{ quota_usage: 100, config: { quota_total: 100 } }] }]);
  await runSchedulerTick(store, g.request as any, at(T));
  assert.equal(store.get(j.id)!.failure!.code, "publishing_limit_reached"); assert.equal(g.calls.length, 2);
});

test("cancelled and locked jobs are skipped", async () => {
  const store = createMemoryScheduleStore();
  const a = job({ state: "cancelled" }); const b = job(); store.put(a as any); store.put(b as any);
  const release = store.claim(b.id);
  const g = graph([]); await runSchedulerTick(store, g.request as any, at(T - 100));
  assert.equal(g.calls.length, 0); release();
});

test("file store is private, survives a new instance and breaks only stale locks", () => {
  const base = mkdtempSync(join(tmpdir(), "ig-sched-test-"));
  try {
    const loc = { root: join(base, "ig-schedule"), durable: true };
    const s1 = createFileScheduleStore(loc); const j = job(); s1.put(j as any);
    assert.equal(statSync(loc.root).mode & 0o777, 0o700);
    assert.equal(statSync(join(loc.root, `job.${j.id}.json`)).mode & 0o777, 0o600);
    const s2 = createFileScheduleStore(loc);
    assert.equal(s2.get(j.id)!.id, j.id); assert.equal(s2.list().length, 1); assert.equal(s2.durable, true);
    const release = s1.claim(j.id); assert.throws(() => s2.claim(j.id)); release();
    const r2 = s2.claim(j.id);
    const old = (Date.now() - 20 * 60 * 1000) / 1000; utimesSync(join(loc.root, `job.${j.id}.lock`), old, old);
    const r3 = s1.claim(j.id); r3(); r2();
    assert.throws(() => s1.get("../../etc"));
    s1.heartbeat(123); assert.equal(s2.lastHeartbeat(), 123);
    writeFileSync(join(loc.root, "job.garbage.json"), "{}");
    assert.equal(s2.list().length, 1);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

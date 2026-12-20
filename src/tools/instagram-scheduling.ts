import { z } from "zod/v3";
import { randomBytes, createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFilePublishingState, createMemoryPublishingState } from "./organic-publishing.js";
import { createFileScheduleStore, createGraphRequest, createMemoryScheduleStore, MAX_ACTIVE_JOBS, newJobId,
  parsePublishTime, safeJobFailure, schedulerFailure, TERMINAL_STATES,
  type GraphRequest, type ScheduleStore, type ScheduledContent, type ScheduledJob } from "../services/ig-scheduler.js";

// Instagram scheduling tools. Meta has no native Instagram scheduling API, so approved jobs are
// stored server-side and published by the background worker (src/ig-scheduler-worker.ts).
// Same safety model as the other publishing tools: preview first with ZERO Meta writes, explicit
// human approval with a single-use token bound to the exact content AND time, no automatic retries.

type Registrar = { tool(name: string, description: string, schema: any, handler: any): unknown };
type Approvals = ReturnType<typeof createMemoryPublishingState>["pending"];
export type InstagramSchedulingDeps = {
  store?: ScheduleStore;
  request?: GraphRequest;
  now?: () => number;
  approvals?: Approvals;
};

const id = z.string().regex(/^\d{1,64}$/);
const jobId = z.string().regex(/^[a-f0-9]{48}$/).describe("Scheduled job ID returned by schedule_instagram_post");
const publicUrl = z.string().url().refine(value => {
  const u = new URL(value);
  return u.protocol === "https:" && !u.username && !u.password;
}, "Use a public HTTPS URL without embedded credentials");
const igUsername = z.string().regex(/^[A-Za-z0-9._]{1,30}$/);
const userTags = z.array(z.object({ username: igUsername,
  x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict()).min(1).max(20);
const caption = z.string().max(2200)
  .refine(c => (c.match(/#[^\s#]+/g) ?? []).length <= 30, "Instagram allows at most 30 hashtags")
  .refine(c => (c.match(/@[A-Za-z0-9._]+/g) ?? []).length <= 20, "Instagram allows at most 20 @mentions")
  .default("");
const scheduleTime = z.union([z.number().int().positive(), z.string().min(1).max(40)])
  .describe("Unix seconds, or ISO-8601 WITH timezone (e.g. 2026-12-21T19:00:00+03:00). 10 minutes to 30 days ahead.");
const approval = { approval_token: z.string().optional(), confidence: z.literal("approved").optional() };

export const scheduleInstagramSchema = z.object({
  ig_account_id: id,
  post_type: z.enum(["IMAGE", "REELS", "CAROUSEL"]),
  media_url: publicUrl.optional().describe("IMAGE or REELS: public HTTPS media URL that must still be reachable at upload time"),
  items: z.array(z.object({
    media_type: z.enum(["IMAGE", "VIDEO"]), media_url: publicUrl,
    alt_text: z.string().max(1000).optional(), user_tags: userTags.optional(),
  }).strict()).min(2).max(10).optional().describe("CAROUSEL only: 2-10 items"),
  caption,
  alt_text: z.string().max(1000).optional().describe("IMAGE only"),
  user_tags: userTags.optional().describe("IMAGE only"),
  location_id: id.optional().describe("Facebook Page ID of a place with a location"),
  collaborators: z.array(igUsername).min(1).max(3).optional(),
  share_to_feed: z.boolean().default(true).describe("REELS only"),
  cover_url: publicUrl.optional().describe("REELS only: public JPEG cover, max 8 MB"),
  thumb_offset: z.number().int().min(0).max(900000).optional().describe("REELS only: cover frame in ms"),
  audio_name: z.string().min(1).max(100).optional().describe("REELS only"),
  scheduled_publish_time: scheduleTime,
  upload_now: z.boolean().default(false).describe("Upload media to Instagram right away (use when media URLs are short-lived). Publish time must then be within 23 hours."),
  ...approval,
}).strict();
const rescheduleSchema = z.object({ job_id: jobId, scheduled_publish_time: scheduleTime, ...approval }).strict();
const cancelSchema = z.object({ job_id: jobId, ...approval }).strict();
const listSchema = z.object({ ig_account_id: id.optional(),
  include_finished: z.boolean().default(false).describe("Also list published, failed, missed and cancelled jobs (latest 50)") }).strict();

const PREP_LEAD_SECONDS = Math.max(300, Math.min(7200, Number(process.env.IG_SCHEDULE_PREP_LEAD_SECONDS) || 900));
const UPLOAD_NOW_MAX_SECONDS = 23 * 3600;

function result(value: unknown, isError = false) {
  return { ...(isError ? { isError: true } : {}), content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
function summary(job: ScheduledJob) {
  const c = job.content;
  return { job_id: job.id, state: job.state, ig_account_id: job.ig_account_id, ig_username: job.ig_username,
    post_type: c.post_type, items: c.post_type === "CAROUSEL" ? c.items?.length ?? 0 : 1,
    caption_preview: c.caption.length > 160 ? c.caption.slice(0, 160) + "..." : c.caption,
    publish_at: job.publish_at, publish_utc: iso(job.publish_at), upload_at_utc: iso(job.prepare_at),
    media_id: job.media_id ?? null, permalink: job.permalink ?? null, failure: job.failure ?? null };
}

export function registerInstagramSchedulingTools(server: Registrar, deps: InstagramSchedulingDeps = {}): void {
  const production = !!process.env.META_ADS_ACCESS_TOKEN && !deps.store;
  let store: ScheduleStore | undefined = deps.store;
  const getStore = () => (store ??= production ? createFileScheduleStore() : createMemoryScheduleStore());
  const request = deps.request ?? createGraphRequest();
  const now = deps.now ?? Date.now;
  let approvals: Approvals | undefined = deps.approvals;
  const getApprovals = () => (approvals ??= production
    ? createFilePublishingState(join(tmpdir(), "meta-ig-schedule-approvals-" +
        createHash("sha256").update(String(process.env.META_ADS_ACCESS_TOKEN)).digest("hex").slice(0, 32))).pending
    : createMemoryPublishingState().pending);

  function authorize(a: Record<string, any>, action: string) {
    const { approval_token, confidence, ...content } = a;
    const hash = createHash("sha256").update(JSON.stringify({ action, ...content })).digest("hex");
    const pending = getApprovals();
    if (confidence !== "approved" || !approval_token) {
      if (confidence || approval_token) throw schedulerFailure("approval", "incomplete_approval");
      for (const [key, entry] of pending) if (entry.expires <= now()) pending.delete(key);
      if (pending.size >= 1000) throw schedulerFailure("approval", "too_many_previews");
      const token = randomBytes(24).toString("hex");
      pending.set(token, { hash, expires: now() + 600000 });
      return result({ status: "confirmation_required", action, preview: content, approval_token: token,
        expires_in_seconds: 600,
        instruction: "Show this exact preview (account, content and publish time) to the user. Only after their explicit approval, call again with identical content, this approval_token and confidence=approved. Nothing has been sent to Meta." });
    }
    const entry = pending.get(approval_token);
    if (!entry) throw schedulerFailure("approval", "approval_missing_or_consumed");
    if (entry.expires <= now()) { pending.delete(approval_token); throw schedulerFailure("approval", "approval_expired"); }
    if (entry.hash !== hash) throw schedulerFailure("approval", "approval_content_mismatch");
    if (!pending.delete(approval_token)) throw schedulerFailure("approval", "approval_already_consumed");
    return null;
  }
  function guarded(fn: (args: unknown) => Promise<unknown>) {
    return async (args: unknown) => {
      try { return await fn(args); }
      catch (error) {
        const failure = error instanceof z.ZodError
          ? { stage: "validation", code: "invalid_arguments",
              issues: error.issues.slice(0, 5).map(i => ({ path: i.path.join("."), message: String(i.message).slice(0, 200) })) }
          : safeJobFailure(error);
        return result({ status: "not_confirmed", failure_stage: failure.stage, failure_code: failure.code,
          ...failure, meta_write_attempted: false,
          message: "Nothing was scheduled or changed. Fix the input and start a new preview." }, true);
      }
    };
  }
  function when(value: number | string): number {
    const parsed = parsePublishTime(value, now());
    if (typeof parsed === "string") throw schedulerFailure("validation", parsed);
    return parsed;
  }
  function prepareAt(publishAt: number, uploadNow: boolean): number {
    const nowS = Math.floor(now() / 1000);
    if (uploadNow) {
      if (publishAt - nowS > UPLOAD_NOW_MAX_SECONDS) throw schedulerFailure("validation", "upload_now_needs_publish_within_23h");
      return nowS;
    }
    return Math.max(nowS, publishAt - PREP_LEAD_SECONDS);
  }

  server.tool("schedule_instagram_post",
    "Schedule an Instagram IMAGE, REELS or CAROUSEL post for 10 minutes to 30 days ahead. Meta has no native Instagram scheduling, so this server stores the approved job and its background worker uploads the media ~15 minutes before go-time and publishes at go-time. Media URLs must still be reachable at upload time; for short-lived URLs set upload_now=true (publish within 23h). Preview first with ZERO Meta writes; explicit human approval binds exact content and time. Manage with list_instagram_scheduled_posts, reschedule_instagram_post and cancel_instagram_scheduled_post.",
    scheduleInstagramSchema.shape, guarded(async raw => {
      const a = scheduleInstagramSchema.parse(raw);
      if (a.post_type === "CAROUSEL") {
        if (!a.items || a.media_url) throw schedulerFailure("validation", "carousel_needs_items_only");
        if (a.alt_text || a.user_tags || a.cover_url || a.thumb_offset !== undefined || a.audio_name)
          throw schedulerFailure("validation", "option_not_valid_for_carousel");
        for (const item of a.items)
          if (item.media_type === "VIDEO" && (item.alt_text || item.user_tags))
            throw schedulerFailure("validation", "alt_text_and_user_tags_are_image_only");
      } else {
        if (!a.media_url || a.items) throw schedulerFailure("validation", "media_url_required");
        if (a.post_type === "IMAGE" && (a.cover_url || a.thumb_offset !== undefined || a.audio_name))
          throw schedulerFailure("validation", "reels_only_option_on_image");
        if (a.post_type === "REELS" && (a.alt_text || a.user_tags))
          throw schedulerFailure("validation", "image_only_option_on_reel");
        if (a.cover_url && a.thumb_offset !== undefined) throw schedulerFailure("validation", "use_cover_url_or_thumb_offset");
      }
      const publishAt = when(a.scheduled_publish_time);
      const prepare = prepareAt(publishAt, a.upload_now);
      const account = await request("GET", `/${a.ig_account_id}`, { fields: "id,username" });
      if (String(account?.id) !== a.ig_account_id) throw schedulerFailure("ownership", "instagram_account_lookup_failed");
      const username = typeof account.username === "string" ? account.username : null;
      const preview = authorize({ ...a, ig_username: username, publish_unix: publishAt, publish_utc: iso(publishAt) },
        "instagram_schedule");
      if (preview) return preview;
      const s = getStore();
      if (s.list().filter(j => !TERMINAL_STATES.has(j.state)).length >= MAX_ACTIVE_JOBS)
        throw schedulerFailure("state", "too_many_scheduled_posts");
      const content: ScheduledContent = { post_type: a.post_type, caption: a.caption,
        ...(a.media_url ? { media_url: a.media_url } : {}), ...(a.items ? { items: a.items } : {}),
        ...(a.alt_text ? { alt_text: a.alt_text } : {}), ...(a.user_tags ? { user_tags: a.user_tags } : {}),
        ...(a.location_id ? { location_id: a.location_id } : {}), ...(a.collaborators ? { collaborators: a.collaborators } : {}),
        ...(a.post_type === "REELS" ? { share_to_feed: a.share_to_feed } : {}),
        ...(a.cover_url ? { cover_url: a.cover_url } : {}), ...(a.thumb_offset !== undefined ? { thumb_offset: a.thumb_offset } : {}),
        ...(a.audio_name ? { audio_name: a.audio_name } : {}) };
      const nowS = Math.floor(now() / 1000);
      const job: ScheduledJob = { id: newJobId(), ig_account_id: a.ig_account_id, ig_username: username, content,
        publish_at: publishAt, prepare_at: prepare, created_at: nowS, updated_at: nowS, state: "scheduled",
        prep_attempts: 0, ...(a.upload_now ? { upload_now: true } : {}), history: [{ at: nowS, state: "scheduled" }] };
      s.put(job);
      return result({ status: "scheduled", platform: "instagram", ...summary(job), store_durable: s.durable,
        ...(s.durable ? {} : { warning: "Schedule store is not on a persistent volume: a redeploy before go-time would lose this job. Set META_SCHEDULE_DIR to a mounted volume." }),
        instruction: "Scheduled on this server (not in Meta's scheduler, so it will not appear in Meta Business Suite). Check with list_instagram_scheduled_posts." });
    }));

  server.tool("list_instagram_scheduled_posts",
    "List Instagram posts scheduled on this server with their state (scheduled, processing, ready, published, failed, missed, cancelled, needs_reconciliation), publish time, and the permalink once published. Read-only; no Meta calls.",
    listSchema.shape, guarded(async raw => {
      const a = listSchema.parse(raw);
      const s = getStore();
      const jobs = s.list().filter(j => !a.ig_account_id || j.ig_account_id === a.ig_account_id);
      const active = jobs.filter(j => !TERMINAL_STATES.has(j.state));
      const finished = a.include_finished
        ? jobs.filter(j => TERMINAL_STATES.has(j.state)).sort((x, y) => y.updated_at - x.updated_at).slice(0, 50) : [];
      const beat = s.lastHeartbeat();
      return result({ active: active.map(summary), finished: finished.map(summary), store_durable: s.durable,
        worker_last_seen_utc: beat ? new Date(beat).toISOString() : null,
        worker_alive: beat !== null && now() - beat < 180000 });
    }));

  server.tool("reschedule_instagram_post",
    "Move a server-scheduled Instagram post to a new time (10 minutes to 30 days ahead) while it has not started uploading. Preview shows old and new times; explicit approval required.",
    rescheduleSchema.shape, guarded(async raw => {
      const a = rescheduleSchema.parse(raw);
      const s = getStore();
      const job = s.get(a.job_id);
      if (!job) throw schedulerFailure("state", "unknown_job");
      if (job.state !== "scheduled") throw schedulerFailure("state", "job_already_uploading_or_finished");
      const publishAt = when(a.scheduled_publish_time);
      const preview = authorize({ ...a, current: summary(job), new_publish_unix: publishAt, new_publish_utc: iso(publishAt) },
        "instagram_reschedule");
      if (preview) return preview;
      const release = s.claim(a.job_id);
      try {
        const current = s.get(a.job_id);
        if (!current || current.state !== "scheduled") throw schedulerFailure("state", "job_already_uploading_or_finished");
        const nowS = Math.floor(now() / 1000);
        const uploadNow = current.upload_now === true;
        Object.assign(current, { publish_at: publishAt, prepare_at: prepareAt(publishAt, uploadNow && publishAt - nowS <= UPLOAD_NOW_MAX_SECONDS),
          updated_at: nowS, history: [...current.history, { at: nowS, state: "scheduled" as const }].slice(-30) });
        s.put(current);
        return result({ status: "rescheduled", ...summary(current) });
      } finally { release(); }
    }));

  server.tool("cancel_instagram_scheduled_post",
    "Cancel a server-scheduled Instagram post that has not been published. Any uploaded, unpublished media simply expires on Instagram. Preview shows the exact job; explicit approval required.",
    cancelSchema.shape, guarded(async raw => {
      const a = cancelSchema.parse(raw);
      const s = getStore();
      const job = s.get(a.job_id);
      if (!job) throw schedulerFailure("state", "unknown_job");
      if (TERMINAL_STATES.has(job.state) || job.state === "publishing") throw schedulerFailure("state", "job_not_cancellable");
      const preview = authorize({ ...a, job: summary(job) }, "instagram_cancel_schedule");
      if (preview) return preview;
      const release = s.claim(a.job_id);
      try {
        const current = s.get(a.job_id);
        if (!current || TERMINAL_STATES.has(current.state) || current.state === "publishing")
          throw schedulerFailure("state", "job_not_cancellable");
        const nowS = Math.floor(now() / 1000);
        Object.assign(current, { state: "cancelled", updated_at: nowS,
          history: [...current.history, { at: nowS, state: "cancelled" as const }].slice(-30) });
        s.put(current);
        return result({ status: "cancelled", ...summary(current) });
      } finally { release(); }
    }));
}

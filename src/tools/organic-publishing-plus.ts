import { z } from "zod/v3";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFilePublishingState, createMemoryPublishingState,
  uploadFacebookReel, loadFacebookCover, uploadFacebookCover } from "./organic-publishing.js";

// Extra organic publishing tools: Instagram carousels, Stories, tags/collabs/location,
// comments and insights; Facebook multi-photo, scheduling, edit/delete, Stories,
// scheduled Reels and video posts. Same safety model as organic-publishing.ts:
// every write is previewed first (zero Meta writes), needs explicit human approval with
// a single-use, content-bound token, never retries automatically and never echoes tokens.

type Registrar = { tool(name: string, description: string, schema: any, handler: any): unknown };
export type PlusRequest = (method: "GET" | "POST" | "DELETE", path: string,
  params?: Record<string, string>, token?: string) => Promise<Record<string, any>>;
type PlusState = ReturnType<typeof createMemoryPublishingState>;
type PlusDeps = {
  uploadVideo: typeof uploadFacebookReel;
  loadCover: typeof loadFacebookCover;
  uploadCover: typeof uploadFacebookCover;
  sleep: (ms: number) => Promise<void>;
};
const defaultDeps: PlusDeps = {
  uploadVideo: uploadFacebookReel, loadCover: loadFacebookCover, uploadCover: uploadFacebookCover,
  sleep: ms => new Promise(done => setTimeout(done, ms)),
};

class PlusFailure extends Error {
  constructor(readonly stage: string, readonly code: string,
    readonly writeAttempted: boolean | null = false,
    readonly meta: Record<string, number> = {}) {
    super(code);
  }
}
function isCodedFailure(error: unknown): error is { stage: string; code: string; writeAttempted: boolean | null; meta?: any } {
  const e = error as any;
  return !!e && typeof e === "object" && typeof e.stage === "string" &&
    typeof e.code === "string" && "writeAttempted" in e;
}
function safeMeta(meta: any) {
  const out: Record<string, number> = {};
  for (const key of ["meta_code", "meta_subcode", "http_status"])
    if (typeof meta?.[key] === "number" && Number.isSafeInteger(meta[key]) && meta[key] >= 0) out[key] = meta[key];
  return out;
}
function providerCodes(data: any, status: number) {
  return safeMeta({ meta_code: data?.error?.code, meta_subcode: data?.error?.error_subcode, http_status: status });
}
function safeFailure(error: unknown) {
  if (isCodedFailure(error)) return { failure_stage: error.stage, failure_code: error.code,
    meta_write_attempted: error.writeAttempted, ...safeMeta(error.meta) };
  if (error instanceof z.ZodError) return { failure_stage: "validation", failure_code: "invalid_arguments",
    meta_write_attempted: false,
    issues: error.issues.slice(0, 5).map(i => ({ path: i.path.join("."), message: String(i.message).slice(0, 200) })) };
  return { failure_stage: "internal", failure_code: "unclassified_failure", meta_write_attempted: null };
}
function result(value: unknown, isError = false) {
  return { ...(isError ? { isError: true } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}
function sha256(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}
function mainToken() {
  const token = process.env.META_ADS_ACCESS_TOKEN;
  if (!token) throw new PlusFailure("config", "missing_access_token");
  return token;
}

// Same transport rules as graphRequest, plus Page post IDs (pageid_postid).
// Credentials only travel in the Authorization header. No automatic retries.
export const plusGraphRequest: PlusRequest = async (method, path, params = {}, token = mainToken()) => {
  if (!/^\/\d{1,64}(?:_\d{1,64})?(?:\/[a-z_]{1,40})?$/.test(path))
    throw new PlusFailure("validation", "invalid_graph_path");
  const url = new URL(`https://graph.facebook.com/v26.0${path}`);
  if (method === "GET") url.search = new URLSearchParams(params).toString();
  try {
    const response = await fetch(url, {
      method,
      redirect: "error",
      headers: { Authorization: `Bearer ${token}`,
        ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
      ...(method === "POST" ? { body: new URLSearchParams(params) } : {}),
      signal: AbortSignal.timeout(30000),
    });
    const data = await response.json() as Record<string, any>;
    if (!response.ok || data.error)
      throw new PlusFailure("meta_graph", "meta_rejected", method !== "GET", providerCodes(data, response.status));
    return data;
  } catch (error) {
    if (error instanceof PlusFailure) throw error;
    throw new PlusFailure("meta_graph", "transport_or_response_failed", method !== "GET");
  }
};

// ── Schemas ──────────────────────────────────────────────────────────────────
const id = z.string().regex(/^\d{1,64}$/);
const postId = z.string().regex(/^\d{1,64}_\d{1,64}$/).describe("Page post ID in pageid_postid form");
const objectId = z.string().regex(/^\d{1,64}(?:_\d{1,64})?$/);
const publicUrl = z.string().url().refine(value => {
  const u = new URL(value);
  return u.protocol === "https:" && !u.username && !u.password;
}, "Use a public HTTPS URL without embedded credentials");
const approval = {
  approval_token: z.string().optional(),
  confidence: z.literal("approved").optional(),
};
const scheduleTime = z.union([z.number().int().positive(), z.string().min(1).max(40)])
  .describe("Unix seconds, or ISO-8601 WITH timezone (e.g. 2026-12-10T18:00:00+03:00). Must be 10 minutes to 30 days ahead.");
const igCaption = z.string().max(2200)
  .refine(c => (c.match(/#[^\s#]+/g) ?? []).length <= 30, "Instagram allows at most 30 hashtags")
  .refine(c => (c.match(/@[A-Za-z0-9._]+/g) ?? []).length <= 20, "Instagram allows at most 20 @mentions")
  .default("");
const igUsername = z.string().regex(/^[A-Za-z0-9._]{1,30}$/);
const userTags = z.array(z.object({ username: igUsername,
  x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict()).min(1).max(20)
  .describe("Image tags: username plus x/y position from 0 to 1");
const collaborators = z.array(igUsername).min(1).max(3)
  .describe("Up to 3 public Instagram usernames invited as collaborators");
const locationId = id.describe("Facebook Page ID of a place with a location");
const fbMessage = z.string().max(63206).default("");

export const instagramCarouselSchema = z.object({
  ig_account_id: id,
  items: z.array(z.object({
    media_type: z.enum(["IMAGE", "VIDEO"]),
    media_url: publicUrl,
    alt_text: z.string().max(1000).optional().describe("Images only"),
    user_tags: userTags.optional().describe("Images only"),
  }).strict()).min(2).max(10),
  caption: igCaption,
  location_id: locationId.optional(),
  collaborators: collaborators.optional(),
  ...approval,
}).strict();
export const instagramStorySchema = z.object({
  ig_account_id: id,
  media_type: z.enum(["IMAGE", "VIDEO"]),
  media_url: publicUrl,
  ...approval,
}).strict();
export const instagramOptionsSchema = z.object({
  ig_account_id: id,
  media_type: z.enum(["IMAGE", "REELS"]),
  media_url: publicUrl,
  caption: igCaption,
  alt_text: z.string().max(1000).optional().describe("IMAGE only"),
  user_tags: userTags.optional().describe("IMAGE only"),
  location_id: locationId.optional(),
  collaborators: collaborators.optional(),
  share_to_feed: z.boolean().default(true).describe("REELS only"),
  cover_url: publicUrl.optional().describe("REELS only: public JPEG cover, max 8 MB"),
  thumb_offset: z.number().int().min(0).max(900000).optional().describe("REELS only: cover frame in ms"),
  audio_name: z.string().min(1).max(100).optional().describe("REELS only: rename original audio"),
  ...approval,
}).strict();
const draftSchema = z.object({ ig_account_id: id, draft_id: id, ...approval }).strict();
const igReadMediaSchema = z.object({ media_id: id,
  limit: z.number().int().min(1).max(100).default(25), after: z.string().max(500).optional() }).strict();
const igInsightsSchema = z.object({ media_id: id,
  metrics: z.string().regex(/^[a-z_]+(?:,[a-z_]+){0,19}$/)
    .default("reach,likes,comments,shares,saved,total_interactions,views") }).strict();
const igCommentSchema = z.object({ ig_account_id: id, media_id: id,
  message: z.string().min(1).max(2200), ...approval }).strict();
const igReplySchema = z.object({ ig_account_id: id, comment_id: id,
  message: z.string().min(1).max(2200), ...approval }).strict();
const igHideSchema = z.object({ ig_account_id: id, comment_id: id, hide: z.boolean().default(true), ...approval }).strict();
const igDeleteCommentSchema = z.object({ ig_account_id: id, comment_id: id, ...approval }).strict();

export const facebookMultiPhotoSchema = z.object({
  page_id: id, message: fbMessage, photo_urls: z.array(publicUrl).min(2).max(10), ...approval,
}).strict();
export const facebookScheduleSchema = z.object({
  page_id: id, message: fbMessage, link: publicUrl.optional(),
  photo_urls: z.array(publicUrl).min(1).max(10).optional(),
  scheduled_publish_time: scheduleTime, ...approval,
}).strict();
const pagePostSchema = z.object({ page_id: id, post_id: postId }).strict();
const pagePostApprovalSchema = z.object({ page_id: id, post_id: postId, ...approval }).strict();
const rescheduleSchema = z.object({ page_id: id, post_id: postId, scheduled_publish_time: scheduleTime, ...approval }).strict();
const editPostSchema = z.object({ page_id: id, post_id: postId, message: z.string().min(1).max(63206), ...approval }).strict();
const listScheduledSchema = z.object({ page_id: id, limit: z.number().int().min(1).max(100).default(25),
  after: z.string().max(500).optional() }).strict();
const fbCommentSchema = z.object({ page_id: id, object_id: objectId.describe("Page post (pageid_postid), photo or video ID"),
  message: z.string().min(1).max(8000), ...approval }).strict();
const fbReplySchema = z.object({ page_id: id, comment_id: objectId, message: z.string().min(1).max(8000), ...approval }).strict();
const engagementSchema = z.object({ page_id: id, post_id: postId,
  metrics: z.string().regex(/^[a-z_]+(?:,[a-z_]+){0,19}$/).optional()
    .describe("Optional Page post insights metrics, comma separated") }).strict();
export const facebookVideoSchema = z.object({ page_id: id, video_url: publicUrl,
  title: z.string().max(255).optional(), description: fbMessage,
  scheduled_publish_time: scheduleTime.optional(), ...approval }).strict();
const photoStorySchema = z.object({ page_id: id, photo_url: publicUrl, ...approval }).strict();
const videoStorySchema = z.object({ page_id: id, video_url: publicUrl, ...approval }).strict();
export const scheduledReelSchema = z.object({ page_id: id, video_url: publicUrl,
  description: fbMessage, cover_url: publicUrl.optional().describe("Optional public JPEG/PNG cover, max 8 MB"),
  scheduled_publish_time: scheduleTime, ...approval }).strict();
const videoIdSchema = z.object({ page_id: id, video_id: id }).strict();
const videoFinishSchema = z.object({ page_id: id, video_id: id, ...approval }).strict();

// Returns unix seconds, or a fixed failure code.
export function parseScheduleTime(value: number | string, nowMs: number, maxDays = 30): number | string {
  let seconds: number;
  if (typeof value === "number" || /^\d+$/.test(value.trim())) {
    const n = Number(value);
    seconds = n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
  } else {
    const text = value.trim();
    if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) return "schedule_time_needs_timezone";
    const ms = Date.parse(text);
    if (!Number.isFinite(ms)) return "schedule_time_invalid";
    seconds = Math.floor(ms / 1000);
  }
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return "schedule_time_invalid";
  const nowSeconds = Math.floor(nowMs / 1000);
  if (seconds < nowSeconds + 600) return "schedule_time_too_soon";
  if (seconds > nowSeconds + maxDays * 86400) return "schedule_time_too_far";
  return seconds;
}

function plusStateRoot() {
  return join(tmpdir(), "meta-publishing-plus-" + sha256(mainToken()).slice(0, 32));
}

export function registerOrganicPublishingPlusTools(server: Registrar, rawRequest: PlusRequest = plusGraphRequest,
  now: () => number = Date.now, deps: PlusDeps = defaultDeps,
  state: PlusState = rawRequest === plusGraphRequest && process.env.META_ADS_ACCESS_TOKEN
    ? createFilePublishingState(plusStateRoot()) : createMemoryPublishingState()): void {
  // Production state is container-local (shared across MCP session children, not replicas/redeploys).
  const { pending, containers, reels } = state;
  const fail = (stage: string, code: string, write: boolean | null = false) => new PlusFailure(stage, code, write);

  async function call(stage: string, method: "GET" | "POST" | "DELETE", path: string,
    params: Record<string, string> = {}, token?: string): Promise<Record<string, any>> {
    try { return await rawRequest(method, path, params, token); }
    catch (error) {
      throw new PlusFailure(stage, isCodedFailure(error) ? error.code : "operation_failed",
        method !== "GET", isCodedFailure(error) ? safeMeta(error.meta) : {});
    }
  }
  async function pageToken(pageId: string): Promise<string> {
    const page = await call("page_token", "GET", `/${pageId}`, { fields: "id,access_token" }, mainToken());
    if (String(page.id) !== pageId || typeof page.access_token !== "string" || !page.access_token)
      throw fail("page_token", "page_token_unavailable");
    return page.access_token;
  }
  function schedule(value: number | string): number {
    const parsed = parseScheduleTime(value, now());
    if (typeof parsed === "string") throw fail("validation", parsed);
    return parsed;
  }
  function authorize(a: Record<string, any>, platform: string) {
    const { approval_token, confidence, ...content } = a;
    const hash = sha256(JSON.stringify({ platform, ...content }));
    if (confidence !== "approved" || !approval_token) {
      if (confidence || approval_token) throw fail("approval", "incomplete_approval");
      for (const [key, entry] of pending) if (entry.expires <= now()) pending.delete(key);
      if (pending.size >= 1000) throw fail("approval", "too_many_previews");
      const token = randomBytes(24).toString("hex");
      pending.set(token, { hash, expires: now() + 600000 });
      return result({ status: "confirmation_required", platform, preview: content,
        approval_token: token, expires_in_seconds: 600,
        instruction: "Show this exact preview to the user. Only after their explicit approval, call again with identical content, this approval_token and confidence=approved. Nothing has been sent to Meta." });
    }
    const entry = pending.get(approval_token);
    if (!entry) throw fail("approval", "approval_missing_or_consumed");
    if (entry.expires <= now()) { pending.delete(approval_token); throw fail("approval", "approval_expired"); }
    if (entry.hash !== hash) throw fail("approval", "approval_content_mismatch");
    // Consume before networking: a timeout must never replay a possibly successful write.
    if (!pending.delete(approval_token)) throw fail("approval", "approval_already_consumed");
    return null;
  }
  function guarded(fn: (args: unknown) => Promise<unknown>) {
    return async (args: unknown) => {
      try { return await fn(args); }
      catch (error) {
        return result({ status: "not_confirmed", ...safeFailure(error),
          message: "Validation, approval or Meta request failed. No success is confirmed. After a submitted request or timeout, check the destination before creating another preview; never blindly retry." }, true);
      }
    };
  }
  function idFrom(data: Record<string, any>, stage: string, field = "id"): string {
    const value = String(data?.[field] ?? "");
    if (!/^\d{1,64}(?:_\d{1,64})?$/.test(value)) throw new PlusFailure(stage, `missing_${field}`, true);
    return value;
  }

  // ── Instagram containers ───────────────────────────────────────────────────
  async function containerStatus(creation: string) {
    const data = await call("instagram_status", "GET", `/${creation}`, { fields: "status_code" });
    const s = String(data.status_code ?? "");
    return /^(?:FINISHED|IN_PROGRESS|ERROR|EXPIRED|PUBLISHED)$/.test(s) ? s : "UNKNOWN";
  }
  async function waitFor(ids: string[], rounds: number): Promise<"FINISHED" | "IN_PROGRESS" | "ERROR" | "UNKNOWN"> {
    try {
      for (let round = 0; round < rounds; round++) {
        let waiting = false;
        for (const creation of ids) {
          const s = await containerStatus(creation);
          if (s === "ERROR" || s === "EXPIRED") return "ERROR";
          if (s !== "FINISHED") waiting = true;
        }
        if (!waiting) return "FINISHED";
        if (round < rounds - 1) await deps.sleep(4000);
      }
      return "IN_PROGRESS";
    } catch { return "UNKNOWN"; }
  }
  async function publishTracked(owner: string, creation: string) {
    const release = state.claim("containers", creation);
    try {
      const entry = containers.get(creation);
      if (!entry || entry.owner !== owner || entry.published || entry.kind === "carousel_draft")
        throw fail("state", "container_consumed_or_unknown");
      // Persist before sending so another session cannot publish the same container.
      entry.published = true; containers.set(creation, entry);
      const data = await call("instagram_publish", "POST", `/${owner}/media_publish`, { creation_id: creation });
      const media = idFrom(data, "instagram_publish");
      if (entry.draft_id) {
        const draft = containers.get(entry.draft_id);
        if (draft) containers.set(entry.draft_id, { ...draft, published: true });
      }
      return result({ status: "published", platform: "instagram", kind: entry.kind,
        ig_account_id: owner, id: media, creation_id: creation });
    } finally { release(); }
  }
  async function createTracked(owner: string, params: Record<string, string>, content: unknown, kind: string,
    extra: Record<string, unknown> = {}) {
    const created = await call("instagram_container_create", "POST", `/${owner}/media`, params);
    const creation = idFrom(created, "instagram_container_create");
    try { containers.set(creation, { owner, published: false, kind, content, ...extra }); }
    catch { return { creation, tracked: false }; }
    return { creation, tracked: true };
  }
  async function finishSingle(owner: string, creation: string, rounds: number) {
    const s = await waitFor([creation], rounds);
    if (s === "UNKNOWN") return result({ status: "container_created_status_unknown", creation_id: creation,
      ig_account_id: owner, published: false,
      instruction: "Use check_instagram_draft on this ID. Do not recreate it." });
    if (s === "ERROR") return result({ status: "container_failed", creation_id: creation, ig_account_id: owner,
      published: false, instruction: "Meta could not process this media (check format, size and aspect ratio). Fix the media and start a new preview." }, true);
    if (s !== "FINISHED") return result({ status: "container_not_published", creation_id: creation,
      ig_account_id: owner, published: false,
      instruction: "Still processing. Use check_instagram_draft, then publish_instagram_draft with this ID and a fresh preview/approval. Do not recreate it." });
    return publishTracked(owner, creation);
  }
  function untracked(owner: string, creation: string) {
    return result({ status: "container_created_state_unknown", creation_id: creation, ig_account_id: owner,
      published: false, meta_write_attempted: true,
      instruction: "Container created but local tracking failed. Reconcile manually; do not recreate or blindly retry." }, true);
  }
  function addPlacement(params: Record<string, string>, a: { location_id?: string; collaborators?: string[] }) {
    if (a.location_id) params.location_id = a.location_id;
    if (a.collaborators) params.collaborators = JSON.stringify(a.collaborators);
    return params;
  }
  async function advanceCarousel(owner: string, draftId: string, rounds: number) {
    const draft = containers.get(draftId);
    if (!draft || draft.kind !== "carousel_draft" || draft.owner !== owner || draft.published || draft.failed)
      throw fail("state", "carousel_draft_unknown_or_closed");
    if (draft.parent) return finishSingle(owner, draft.parent, rounds);
    const s = await waitFor(draft.children, rounds);
    if (s === "UNKNOWN") return result({ status: "carousel_status_unknown", draft_id: draftId, ig_account_id: owner,
      published: false, instruction: "Use check_instagram_draft on draft_id. Do not recreate the carousel." });
    if (s === "ERROR") {
      containers.set(draftId, { ...draft, failed: true });
      return result({ status: "carousel_item_failed", draft_id: draftId, ig_account_id: owner, published: false,
        instruction: "One item failed processing (format/size/aspect ratio). Fix it and start a new carousel preview." }, true);
    }
    if (s !== "FINISHED") return result({ status: "carousel_items_processing", draft_id: draftId,
      ig_account_id: owner, published: false,
      instruction: "Items still processing. Later call publish_instagram_draft with this draft_id and a fresh preview/approval. Do not recreate the carousel." });
    if (draft.parent_attempted) throw fail("state", "carousel_parent_requires_reconciliation");
    containers.set(draftId, { ...draft, parent_attempted: true });
    const content = draft.content;
    const params = addPlacement({ media_type: "CAROUSEL", children: draft.children.join(","),
      caption: content.caption }, content);
    const created = await call("instagram_container_create", "POST", `/${owner}/media`, params);
    const parent = idFrom(created, "instagram_container_create");
    try {
      containers.set(parent, { owner, published: false, kind: "carousel", content, draft_id: draftId });
      containers.set(draftId, { ...draft, parent_attempted: true, parent });
    } catch { return untracked(owner, parent); }
    return finishSingle(owner, parent, 2);
  }

  server.tool("publish_instagram_carousel",
    "Publish an Instagram carousel of 2-10 images and/or videos with caption, optional alt text and user tags per image, location and up to 3 collaborators. First call is a local preview with ZERO Meta writes; requires explicit human approval and the single-use token. If videos are still processing, returns a draft_id for publish_instagram_draft. No automatic retries.",
    instagramCarouselSchema.shape, guarded(async raw => {
      const a = instagramCarouselSchema.parse(raw);
      for (const item of a.items)
        if (item.media_type === "VIDEO" && (item.alt_text || item.user_tags))
          throw fail("validation", "alt_text_and_user_tags_are_image_only");
      const preview = authorize(a, "instagram_carousel");
      if (preview) return preview;
      if (containers.size >= 1000) throw fail("state", "container_capacity_reached");
      const { approval_token, confidence, ...content } = a;
      const children: string[] = [];
      let draftId = "";
      for (const item of a.items) {
        const params: Record<string, string> = { is_carousel_item: "true" };
        if (item.media_type === "IMAGE") {
          params.image_url = item.media_url;
          if (item.alt_text) params.alt_text = item.alt_text;
          if (item.user_tags) params.user_tags = JSON.stringify(item.user_tags);
        } else Object.assign(params, { media_type: "VIDEO", video_url: item.media_url });
        try {
          const created = await call("instagram_container_create", "POST", `/${a.ig_account_id}/media`, params);
          children.push(idFrom(created, "instagram_container_create"));
          draftId ||= children[0];
          containers.set(draftId, { owner: a.ig_account_id, published: false, kind: "carousel_draft",
            content, children: [...children], expected_items: a.items.length });
        } catch (error) {
          if (draftId) try { containers.set(draftId, { owner: a.ig_account_id, published: false,
            kind: "carousel_draft", content, children: [...children], failed: true }); } catch {}
          return result({ status: "carousel_not_created", ...safeFailure(error), draft_id: draftId || null,
            items_created: children.length, published: false,
            instruction: "Nothing was published. Unpublished item containers expire on their own. Fix the failing item and start a new preview." }, true);
        }
      }
      const hasVideo = a.items.some(item => item.media_type === "VIDEO");
      return advanceCarousel(a.ig_account_id, draftId, hasVideo ? 4 : 2);
    }));

  server.tool("publish_instagram_story",
    "Publish one Instagram Story (IMAGE or VIDEO) from a public HTTPS URL. Stories have no caption and disappear after 24 hours. Preview first with ZERO Meta writes; explicit human approval required. If processing is pending, use publish_instagram_draft with the returned creation_id.",
    instagramStorySchema.shape, guarded(async raw => {
      const a = instagramStorySchema.parse(raw);
      const preview = authorize(a, "instagram_story");
      if (preview) return preview;
      if (containers.size >= 1000) throw fail("state", "container_capacity_reached");
      const { approval_token, confidence, ...content } = a;
      const params: Record<string, string> = { media_type: "STORIES",
        ...(a.media_type === "IMAGE" ? { image_url: a.media_url } : { video_url: a.media_url }) };
      const { creation, tracked } = await createTracked(a.ig_account_id, params, content, "story");
      if (!tracked) return untracked(a.ig_account_id, creation);
      return finishSingle(a.ig_account_id, creation, a.media_type === "VIDEO" ? 4 : 2);
    }));

  server.tool("publish_instagram_post_with_options",
    "Publish one Instagram IMAGE or REELS post with the full option set: caption, alt text and user tags (image), location, up to 3 collaborators, Reels cover_url or thumb_offset, audio_name and share_to_feed. Preview first with ZERO Meta writes; explicit human approval required. If processing is pending, use publish_instagram_draft.",
    instagramOptionsSchema.shape, guarded(async raw => {
      const a = instagramOptionsSchema.parse(raw);
      if (a.media_type === "IMAGE" && (a.cover_url || a.thumb_offset !== undefined || a.audio_name))
        throw fail("validation", "reels_only_option_on_image");
      if (a.media_type === "REELS" && (a.alt_text || a.user_tags))
        throw fail("validation", "image_only_option_on_reel");
      if (a.cover_url && a.thumb_offset !== undefined) throw fail("validation", "use_cover_url_or_thumb_offset");
      const preview = authorize(a, "instagram_post_options");
      if (preview) return preview;
      if (containers.size >= 1000) throw fail("state", "container_capacity_reached");
      const { approval_token, confidence, ...content } = a;
      const params: Record<string, string> = { caption: a.caption };
      if (a.media_type === "IMAGE") {
        params.image_url = a.media_url;
        if (a.alt_text) params.alt_text = a.alt_text;
        if (a.user_tags) params.user_tags = JSON.stringify(a.user_tags);
      } else {
        Object.assign(params, { media_type: "REELS", video_url: a.media_url, share_to_feed: String(a.share_to_feed) });
        if (a.cover_url) params.cover_url = a.cover_url;
        if (a.thumb_offset !== undefined) params.thumb_offset = String(a.thumb_offset);
        if (a.audio_name) params.audio_name = a.audio_name;
      }
      addPlacement(params, a);
      const { creation, tracked } = await createTracked(a.ig_account_id, params, content,
        a.media_type === "IMAGE" ? "image" : "reel");
      if (!tracked) return untracked(a.ig_account_id, creation);
      return finishSingle(a.ig_account_id, creation, a.media_type === "REELS" ? 4 : 2);
    }));

  server.tool("check_instagram_draft",
    "Read processing status of an Instagram container or carousel draft created by the publishing-plus tools (stories, carousels, posts with options). Read-only; never publishes.",
    { draft_id: id }, guarded(async raw => {
      const a = z.object({ draft_id: id }).strict().parse(raw);
      const entry = containers.get(a.draft_id);
      if (!entry) throw fail("state", "unknown_draft");
      if (entry.kind === "carousel_draft") {
        const items = [];
        for (const child of entry.children as string[]) items.push({ creation_id: child, status_code: await containerStatus(child) });
        return result({ draft_id: a.draft_id, kind: "carousel_draft", ig_account_id: entry.owner,
          published: entry.published === true, failed: entry.failed === true, items,
          parent_creation_id: entry.parent ?? null,
          parent_status_code: entry.parent ? await containerStatus(entry.parent) : null });
      }
      return result({ draft_id: a.draft_id, kind: entry.kind, ig_account_id: entry.owner,
        published: entry.published === true, status_code: await containerStatus(a.draft_id) });
    }));

  server.tool("publish_instagram_draft",
    "Publish a pending Instagram container or carousel draft created by the publishing-plus tools, once Meta finished processing. First call previews the original content; a fresh explicit approval is required. Never recreates media or publishes foreign containers.",
    draftSchema.shape, guarded(async raw => {
      const a = draftSchema.parse(raw);
      const entry = containers.get(a.draft_id);
      if (!entry || entry.owner !== a.ig_account_id || entry.published || entry.failed)
        throw fail("state", "draft_unknown_or_closed");
      const preview = authorize({ ...a, kind: entry.kind, post: entry.content }, "instagram_draft");
      if (preview) return preview;
      if (entry.kind === "carousel_draft") {
        const release = state.claim("containers", a.draft_id);
        try { return await advanceCarousel(a.ig_account_id, a.draft_id, 1); }
        finally { release(); }
      }
      if (await containerStatus(a.draft_id) !== "FINISHED") throw fail("instagram_status", "container_not_ready");
      return publishTracked(a.ig_account_id, a.draft_id);
    }));

  server.tool("get_instagram_publishing_limit",
    "Read the Instagram account's 24-hour content publishing quota (Meta allows a limited number of API posts per day). Read-only.",
    { ig_account_id: id }, guarded(async raw => {
      const a = z.object({ ig_account_id: id }).strict().parse(raw);
      const data = await call("meta_read", "GET", `/${a.ig_account_id}/content_publishing_limit`,
        { fields: "config,quota_usage" });
      const row = Array.isArray(data.data) ? data.data[0] ?? {} : {};
      return result({ ig_account_id: a.ig_account_id, quota_usage: row.quota_usage ?? null,
        quota_total: row.config?.quota_total ?? null, quota_duration_seconds: row.config?.quota_duration ?? null });
    }));

  server.tool("get_instagram_media_insights",
    "Read insights for one Instagram post, Reel, carousel or Story (default: reach, likes, comments, shares, saved, total_interactions, views). Metric availability depends on media type. Read-only.",
    igInsightsSchema.shape, guarded(async raw => {
      const a = igInsightsSchema.parse(raw);
      const data = await call("meta_read", "GET", `/${a.media_id}/insights`, { metric: a.metrics });
      const metrics: Record<string, unknown> = {};
      for (const row of Array.isArray(data.data) ? data.data : [])
        if (typeof row?.name === "string") metrics[row.name] = row.values?.[0]?.value ?? row.total_value?.value ?? null;
      return result({ media_id: a.media_id, metrics });
    }));

  server.tool("list_instagram_comments",
    "List comments (with replies) on one Instagram media item. Read-only.",
    igReadMediaSchema.shape, guarded(async raw => {
      const a = igReadMediaSchema.parse(raw);
      const params: Record<string, string> = { limit: String(a.limit),
        fields: "id,text,username,timestamp,like_count,hidden,replies{id,text,username,timestamp}" };
      if (a.after) params.after = a.after;
      const data = await call("meta_read", "GET", `/${a.media_id}/comments`, params);
      return result({ media_id: a.media_id, comments: Array.isArray(data.data) ? data.data : [],
        next_cursor: data.paging?.cursors?.after ?? null });
    }));

  async function igMediaTarget(owner: string, mediaId: string) {
    const account = await call("meta_read", "GET", `/${owner}`, { fields: "id,username" });
    const media = await call("meta_read", "GET", `/${mediaId}`, { fields: "id,username,permalink,media_type" });
    if (String(account.id) !== owner || String(media.id) !== mediaId ||
      typeof account.username !== "string" || media.username !== account.username)
      throw fail("ownership", "media_not_owned_by_account");
    return { ig_account_id: owner, media_id: mediaId, username: account.username,
      permalink: typeof media.permalink === "string" ? media.permalink : null,
      media_type: typeof media.media_type === "string" ? media.media_type : null };
  }
  async function igCommentTarget(owner: string, commentId: string) {
    const comment = await call("meta_read", "GET", `/${commentId}`, { fields: "id,text,username,media" });
    if (String(comment.id) !== commentId || !/^\d+$/.test(String(comment.media?.id)))
      throw fail("ownership", "comment_lookup_failed");
    const media = await igMediaTarget(owner, String(comment.media.id));
    return { ...media, comment_id: commentId,
      comment_author: typeof comment.username === "string" ? comment.username : null,
      comment_text: typeof comment.text === "string" ? comment.text.slice(0, 500) : "" };
  }
  server.tool("post_instagram_comment",
    "Post a comment as the Instagram account on its OWN media (e.g. a first comment with hashtags). Verifies ownership, previews the exact target and text, then needs explicit human approval.",
    igCommentSchema.shape, guarded(async raw => {
      const a = igCommentSchema.parse(raw);
      const target = await igMediaTarget(a.ig_account_id, a.media_id);
      const preview = authorize({ ...a, target }, "instagram_comment");
      if (preview) return preview;
      const data = await call("instagram_comment", "POST", `/${a.media_id}/comments`, { message: a.message });
      return result({ status: "commented", platform: "instagram", media_id: a.media_id, comment_id: idFrom(data, "instagram_comment") });
    }));
  server.tool("reply_instagram_comment",
    "Reply as the Instagram account to a comment on its OWN media. Verifies ownership, previews the comment being answered, then needs explicit human approval.",
    igReplySchema.shape, guarded(async raw => {
      const a = igReplySchema.parse(raw);
      const target = await igCommentTarget(a.ig_account_id, a.comment_id);
      const preview = authorize({ ...a, target }, "instagram_reply");
      if (preview) return preview;
      const data = await call("instagram_comment", "POST", `/${a.comment_id}/replies`, { message: a.message });
      return result({ status: "replied", platform: "instagram", comment_id: a.comment_id, reply_id: idFrom(data, "instagram_comment") });
    }));
  server.tool("hide_instagram_comment",
    "Hide (or unhide with hide=false) a comment on the account's OWN Instagram media. Preview and explicit approval required.",
    igHideSchema.shape, guarded(async raw => {
      const a = igHideSchema.parse(raw);
      const target = await igCommentTarget(a.ig_account_id, a.comment_id);
      const preview = authorize({ ...a, target }, "instagram_hide_comment");
      if (preview) return preview;
      const data = await call("instagram_comment", "POST", `/${a.comment_id}`, { hide: String(a.hide) });
      if (data.success !== true) throw new PlusFailure("instagram_comment", "hide_not_confirmed", true);
      return result({ status: a.hide ? "hidden" : "unhidden", comment_id: a.comment_id });
    }));
  server.tool("delete_instagram_comment",
    "IRREVERSIBLY delete a comment on the account's OWN Instagram media. Preview shows the exact comment; explicit approval required. Does not delete posts.",
    igDeleteCommentSchema.shape, guarded(async raw => {
      const a = igDeleteCommentSchema.parse(raw);
      const target = await igCommentTarget(a.ig_account_id, a.comment_id);
      const preview = authorize({ ...a, target }, "instagram_delete_comment");
      if (preview) return preview;
      const data = await call("instagram_comment", "DELETE", `/${a.comment_id}`);
      if (data.success !== true) throw new PlusFailure("instagram_comment", "delete_not_confirmed", true);
      return result({ status: "deleted", comment_id: a.comment_id });
    }));

  // ── Facebook Page posts ────────────────────────────────────────────────────
  function ownPost(pageId: string, post: string) {
    if (!post.startsWith(`${pageId}_`)) throw fail("ownership", "post_not_on_page");
  }
  async function postTarget(pageId: string, post: string, token: string) {
    ownPost(pageId, post);
    const p = await call("meta_read", "GET", `/${post}`,
      { fields: "id,message,is_published,scheduled_publish_time,permalink_url" }, token);
    if (String(p.id) !== post) throw fail("ownership", "post_lookup_mismatch");
    const message = typeof p.message === "string" ? p.message : "";
    const scheduled = Number(p.scheduled_publish_time);
    return { page_id: pageId, post_id: post, is_published: p.is_published !== false,
      scheduled_publish_time: Number.isSafeInteger(scheduled) && scheduled > 0 ? scheduled : null,
      message_preview: message.slice(0, 280), message_sha256: sha256(message),
      permalink_url: typeof p.permalink_url === "string" ? p.permalink_url : null };
  }
  async function uploadUnpublishedPhotos(pageId: string, token: string, urls: string[], temporary: boolean) {
    const ids: string[] = [];
    for (const url of urls) {
      const photo = await call("facebook_photo_upload", "POST", `/${pageId}/photos`,
        { url, published: "false", ...(temporary ? { temporary: "true" } : {}) }, token);
      ids.push(idFrom(photo, "facebook_photo_upload"));
    }
    return ids;
  }
  function attachedMedia(ids: string[]) {
    const params: Record<string, string> = {};
    ids.forEach((media, index) => { params[`attached_media[${index}]`] = JSON.stringify({ media_fbid: media }); });
    return params;
  }
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

  server.tool("publish_facebook_multi_photo_post",
    "Publish a Facebook Page post with 2-10 photos (album-style feed post) and one message. Photos upload unpublished, then one feed post attaches them. Preview first with ZERO Meta writes; explicit human approval required.",
    facebookMultiPhotoSchema.shape, guarded(async raw => {
      const a = facebookMultiPhotoSchema.parse(raw);
      const preview = authorize(a, "facebook_multi_photo");
      if (preview) return preview;
      const token = await pageToken(a.page_id);
      const photos = await uploadUnpublishedPhotos(a.page_id, token, a.photo_urls, false);
      const data = await call("facebook_post", "POST", `/${a.page_id}/feed`,
        { message: a.message, ...attachedMedia(photos) }, token);
      return result({ status: "published", platform: "facebook", page_id: a.page_id,
        post_id: idFrom(data, "facebook_post"), photo_ids: photos });
    }));

  server.tool("schedule_facebook_post",
    "Schedule a Facebook Page post (text, link, one photo or 2-10 photos) for 10 minutes to 30 days ahead using Meta's native scheduling. Preview shows the exact UTC time with ZERO Meta writes; explicit human approval required. Manage with list_facebook_scheduled_posts, reschedule_facebook_post, publish_facebook_scheduled_post_now and cancel_facebook_scheduled_post.",
    facebookScheduleSchema.shape, guarded(async raw => {
      const a = facebookScheduleSchema.parse(raw);
      if (!a.message.trim() && !a.link && !a.photo_urls) throw fail("validation", "empty_post");
      if (a.link && a.photo_urls) throw fail("validation", "link_and_photos_are_exclusive");
      const when = schedule(a.scheduled_publish_time);
      const preview = authorize({ ...a, scheduled_unix: when, scheduled_utc: iso(when) }, "facebook_schedule");
      if (preview) return preview;
      const token = await pageToken(a.page_id);
      const timing = { published: "false", scheduled_publish_time: String(when) };
      let data: Record<string, any>;
      if (a.photo_urls?.length === 1)
        data = await call("facebook_post", "POST", `/${a.page_id}/photos`,
          { url: a.photo_urls[0], caption: a.message, ...timing }, token);
      else if (a.photo_urls)
        data = await call("facebook_post", "POST", `/${a.page_id}/feed`, { message: a.message,
          ...attachedMedia(await uploadUnpublishedPhotos(a.page_id, token, a.photo_urls, true)), ...timing }, token);
      else
        data = await call("facebook_post", "POST", `/${a.page_id}/feed`,
          { message: a.message, ...(a.link ? { link: a.link } : {}), ...timing }, token);
      const post = typeof data.post_id === "string" ? data.post_id : idFrom(data, "facebook_post");
      return result({ status: "scheduled", platform: "facebook", page_id: a.page_id, post_id: post,
        ...(data.post_id ? { photo_id: String(data.id) } : {}),
        scheduled_publish_time: when, scheduled_utc: iso(when) });
    }));

  server.tool("list_facebook_scheduled_posts",
    "List scheduled (not yet published) posts on a Facebook Page with their publish times. Read-only.",
    listScheduledSchema.shape, guarded(async raw => {
      const a = listScheduledSchema.parse(raw);
      const token = await pageToken(a.page_id);
      const params: Record<string, string> = { limit: String(a.limit),
        fields: "id,message,scheduled_publish_time,created_time,is_published" };
      if (a.after) params.after = a.after;
      const data = await call("meta_read", "GET", `/${a.page_id}/scheduled_posts`, params, token);
      const posts = (Array.isArray(data.data) ? data.data : []).map((p: any) => {
        const t = Number(p.scheduled_publish_time);
        const message = typeof p.message === "string" ? p.message : "";
        return { post_id: p.id, message_preview: message.length > 160 ? message.slice(0, 160) + "..." : message,
          scheduled_publish_time: Number.isSafeInteger(t) ? t : null,
          scheduled_utc: Number.isSafeInteger(t) && t > 0 ? iso(t) : null, created_time: p.created_time ?? null };
      });
      return result({ page_id: a.page_id, posts, count: posts.length, next_cursor: data.paging?.cursors?.after ?? null });
    }));

  server.tool("get_facebook_post",
    "Read one Facebook Page post: message preview, published or scheduled state, scheduled time and permalink. Read-only.",
    pagePostSchema.shape, guarded(async raw => {
      const a = pagePostSchema.parse(raw);
      const token = await pageToken(a.page_id);
      const target = await postTarget(a.page_id, a.post_id, token);
      return result({ ...target, scheduled_utc: target.scheduled_publish_time ? iso(target.scheduled_publish_time) : null });
    }));

  function requireScheduled(target: Awaited<ReturnType<typeof postTarget>>) {
    if (target.is_published || !target.scheduled_publish_time) throw fail("validation", "post_is_not_scheduled");
  }
  server.tool("reschedule_facebook_post",
    "Move a scheduled (unpublished) Facebook Page post to a new time 10 minutes to 30 days ahead. Preview shows old and new times; explicit approval required. Refuses published posts.",
    rescheduleSchema.shape, guarded(async raw => {
      const a = rescheduleSchema.parse(raw);
      const when = schedule(a.scheduled_publish_time);
      const token = await pageToken(a.page_id);
      const target = await postTarget(a.page_id, a.post_id, token);
      requireScheduled(target);
      const preview = authorize({ ...a, target, scheduled_unix: when, scheduled_utc: iso(when) }, "facebook_reschedule");
      if (preview) return preview;
      const data = await call("facebook_post_update", "POST", `/${a.post_id}`, { scheduled_publish_time: String(when) }, token);
      if (data.success !== true) throw new PlusFailure("facebook_post_update", "update_not_confirmed", true);
      return result({ status: "rescheduled", post_id: a.post_id, scheduled_publish_time: when, scheduled_utc: iso(when) });
    }));
  server.tool("publish_facebook_scheduled_post_now",
    "Publish a scheduled (unpublished) Facebook Page post immediately. Preview shows the exact post; explicit approval required.",
    pagePostApprovalSchema.shape, guarded(async raw => {
      const a = pagePostApprovalSchema.parse(raw);
      const token = await pageToken(a.page_id);
      const target = await postTarget(a.page_id, a.post_id, token);
      requireScheduled(target);
      const preview = authorize({ ...a, target }, "facebook_publish_now");
      if (preview) return preview;
      const data = await call("facebook_post_update", "POST", `/${a.post_id}`, { is_published: "true" }, token);
      if (data.success !== true) throw new PlusFailure("facebook_post_update", "publish_not_confirmed", true);
      return result({ status: "published", post_id: a.post_id });
    }));
  server.tool("cancel_facebook_scheduled_post",
    "Cancel (delete) a scheduled Facebook Page post that has NOT been published yet. Preview shows the exact post; explicit approval required. Refuses published posts.",
    pagePostApprovalSchema.shape, guarded(async raw => {
      const a = pagePostApprovalSchema.parse(raw);
      const token = await pageToken(a.page_id);
      const target = await postTarget(a.page_id, a.post_id, token);
      requireScheduled(target);
      const preview = authorize({ ...a, target }, "facebook_cancel_scheduled");
      if (preview) return preview;
      const data = await call("facebook_delete", "DELETE", `/${a.post_id}`, {}, token);
      if (data.success !== true) throw new PlusFailure("facebook_delete", "deletion_not_confirmed", true);
      return result({ status: "cancelled", post_id: a.post_id });
    }));
  server.tool("edit_facebook_post",
    "Replace the message of an existing Facebook Page post (published or scheduled). Preview shows the current text fingerprint and new text; explicit approval required. Media cannot be changed.",
    editPostSchema.shape, guarded(async raw => {
      const a = editPostSchema.parse(raw);
      const token = await pageToken(a.page_id);
      const target = await postTarget(a.page_id, a.post_id, token);
      const preview = authorize({ ...a, target }, "facebook_edit");
      if (preview) return preview;
      const data = await call("facebook_post_update", "POST", `/${a.post_id}`, { message: a.message }, token);
      if (data.success !== true) throw new PlusFailure("facebook_post_update", "update_not_confirmed", true);
      return result({ status: "updated", post_id: a.post_id });
    }));
  server.tool("delete_facebook_post",
    "IRREVERSIBLY delete one Facebook Page post (published or scheduled). Reads the exact target first; ZERO DELETE calls until explicit human approval. Instagram is unchanged. For Page videos/Reels use delete_facebook_page_video.",
    pagePostApprovalSchema.shape, guarded(async raw => {
      const a = pagePostApprovalSchema.parse(raw);
      const token = await pageToken(a.page_id);
      const target = await postTarget(a.page_id, a.post_id, token);
      const preview = authorize({ ...a, target }, "facebook_delete_post");
      if (preview) return preview;
      const data = await call("facebook_delete", "DELETE", `/${a.post_id}`, {}, token);
      if (data.success !== true) throw new PlusFailure("facebook_delete", "deletion_not_confirmed", true);
      return result({ status: "deleted", post_id: a.post_id,
        instruction: "Only this Facebook post was deleted. Instagram is unchanged." });
    }));

  server.tool("comment_on_facebook_post",
    "Comment as the Page on its OWN post, photo or video (e.g. a first comment with a link). Verifies the object belongs to the Page, previews exact text, explicit approval required.",
    fbCommentSchema.shape, guarded(async raw => {
      const a = fbCommentSchema.parse(raw);
      const token = await pageToken(a.page_id);
      const object = await call("meta_read", "GET", `/${a.object_id}`, { fields: "id,from" }, token);
      if (String(object.id) !== a.object_id || String(object.from?.id) !== a.page_id)
        throw fail("ownership", "object_not_owned_by_page");
      const preview = authorize(a, "facebook_comment");
      if (preview) return preview;
      const data = await call("facebook_comment", "POST", `/${a.object_id}/comments`, { message: a.message }, token);
      return result({ status: "commented", platform: "facebook", object_id: a.object_id, comment_id: idFrom(data, "facebook_comment") });
    }));
  server.tool("reply_to_facebook_comment",
    "Reply as the Page to a comment. Preview shows the comment author and text being answered; explicit approval required.",
    fbReplySchema.shape, guarded(async raw => {
      const a = fbReplySchema.parse(raw);
      const token = await pageToken(a.page_id);
      const comment = await call("meta_read", "GET", `/${a.comment_id}`, { fields: "id,message,from" }, token);
      if (String(comment.id) !== a.comment_id) throw fail("ownership", "comment_lookup_failed");
      const target = { comment_id: a.comment_id,
        comment_author: typeof comment.from?.name === "string" ? comment.from.name.slice(0, 160) : null,
        comment_text: typeof comment.message === "string" ? comment.message.slice(0, 500) : "" };
      const preview = authorize({ ...a, target }, "facebook_reply");
      if (preview) return preview;
      const data = await call("facebook_comment", "POST", `/${a.comment_id}/comments`, { message: a.message }, token);
      return result({ status: "replied", comment_id: a.comment_id, reply_id: idFrom(data, "facebook_comment") });
    }));
  server.tool("get_facebook_post_engagement",
    "Read reactions, comments and shares totals for a Facebook Page post, plus optional Page post insights metrics. Read-only.",
    engagementSchema.shape, guarded(async raw => {
      const a = engagementSchema.parse(raw);
      ownPost(a.page_id, a.post_id);
      const token = await pageToken(a.page_id);
      const data = await call("meta_read", "GET", `/${a.post_id}`, {
        fields: "id,shares,reactions.limit(0).summary(total_count),comments.limit(0).summary(total_count)" }, token);
      const out: Record<string, unknown> = { post_id: a.post_id,
        reactions: data.reactions?.summary?.total_count ?? null,
        comments: data.comments?.summary?.total_count ?? null, shares: data.shares?.count ?? 0 };
      if (a.metrics) {
        try {
          const insights = await call("meta_read", "GET", `/${a.post_id}/insights`, { metric: a.metrics }, token);
          const metrics: Record<string, unknown> = {};
          for (const row of Array.isArray(insights.data) ? insights.data : [])
            if (typeof row?.name === "string") metrics[row.name] = row.values?.[0]?.value ?? null;
          out.insights = metrics;
        } catch (error) { out.insights_error = safeFailure(error); }
      }
      return result(out);
    }));

  server.tool("publish_facebook_video",
    "Publish (or schedule 10 minutes to 30 days ahead) a regular Facebook Page video post from a public HTTPS URL, with title and description. Not a Reel: use publish_facebook_reel or schedule_facebook_reel for Reels. Preview first with ZERO Meta writes; explicit approval required. Meta processes the video after upload.",
    facebookVideoSchema.shape, guarded(async raw => {
      const a = facebookVideoSchema.parse(raw);
      const when = a.scheduled_publish_time !== undefined ? schedule(a.scheduled_publish_time) : undefined;
      const preview = authorize({ ...a, ...(when ? { scheduled_unix: when, scheduled_utc: iso(when) } : {}) }, "facebook_video");
      if (preview) return preview;
      const token = await pageToken(a.page_id);
      const data = await call("facebook_video_upload", "POST", `/${a.page_id}/videos`, {
        file_url: a.video_url, description: a.description, ...(a.title ? { title: a.title } : {}),
        ...(when ? { published: "false", scheduled_publish_time: String(when) } : {}) }, token);
      return result({ status: when ? "scheduled_upload_submitted" : "upload_submitted", platform: "facebook",
        page_id: a.page_id, video_id: idFrom(data, "facebook_video_upload"),
        ...(when ? { scheduled_publish_time: when, scheduled_utc: iso(when) } : {}),
        instruction: "Meta is processing the video. Confirm with list_page_videos or get_facebook_video_upload_status; do not re-upload." });
    }));

  server.tool("publish_facebook_photo_story",
    "Publish one photo as a Facebook Page Story (24 hours). Preview first with ZERO Meta writes; explicit approval required.",
    photoStorySchema.shape, guarded(async raw => {
      const a = photoStorySchema.parse(raw);
      const preview = authorize(a, "facebook_photo_story");
      if (preview) return preview;
      const token = await pageToken(a.page_id);
      const [photo] = await uploadUnpublishedPhotos(a.page_id, token, [a.photo_url], false);
      const data = await call("facebook_story", "POST", `/${a.page_id}/photo_stories`, { photo_id: photo }, token);
      if (data.success !== true) throw new PlusFailure("facebook_story", "story_not_confirmed", true);
      return result({ status: "published", platform: "facebook_story", page_id: a.page_id,
        photo_id: photo, ...(data.post_id ? { post_id: String(data.post_id) } : {}) });
    }));

  // ── Facebook video uploads (Video Stories, scheduled Reels) ──────────────────
  type VideoEntry = { owner: string; kind: "video_story" | "reel_scheduled"; content: Record<string, any>;
    blocked: boolean; submitted: boolean; coverHash?: string };
  function phases(data: Record<string, any>) {
    const safe = (v: unknown) => typeof v === "string" &&
      /^(?:ready|uploading|upload_complete|processing|error|expired|in_progress|not_started|complete|published|failed|scheduled)$/i.test(v) ? v : "unknown";
    return { video_status: safe(data.status?.video_status), uploading: safe(data.status?.uploading_phase?.status),
      processing: safe(data.status?.processing_phase?.status), publishing: safe(data.status?.publishing_phase?.status) };
  }
  function trackedVideo(pageId: string, videoId: string): VideoEntry {
    const entry = reels.get(videoId);
    if (!entry || entry.owner !== pageId || !["video_story", "reel_scheduled"].includes(entry.kind))
      throw fail("state", "unknown_video_upload");
    return entry as VideoEntry;
  }
  function reconcileVideo(videoId: string, entry: VideoEntry, error: unknown) {
    return result({ status: "video_action_unknown", page_id: entry.owner, video_id: videoId, kind: entry.kind,
      ...safeFailure(error), meta_write_attempted: true,
      instruction: "Do not recreate, re-upload or blindly retry. Read get_facebook_video_upload_status and reconcile manually." }, true);
  }
  async function finishVideo(videoId: string, entry: VideoEntry, token: string, cover?: Uint8Array) {
    const status = await call("facebook_status", "GET", `/${videoId}`, { fields: "status" }, token);
    const st = phases(status);
    if (st.publishing === "complete" || st.publishing === "in_progress" || st.publishing === "scheduled") {
      entry.submitted = true; entry.blocked = true; reels.set(videoId, entry);
      return result({ status: "already_submitted", page_id: entry.owner, video_id: videoId, kind: entry.kind, ...st });
    }
    if (status.status?.uploading_phase?.error || status.status?.processing_phase?.error ||
      status.status?.publishing_phase?.error || ["error", "failed", "expired"].includes(st.video_status))
      throw fail("facebook_status", "facebook_phase_error");
    if (st.uploading !== "complete") {
      entry.blocked = false; reels.set(videoId, entry);
      return result({ status: "upload_pending", page_id: entry.owner, video_id: videoId, kind: entry.kind, ...st,
        instruction: "Meta is still receiving the file. Later call finish_facebook_video_upload with this video_id and a fresh preview/approval. Do not re-upload." });
    }
    const params: Record<string, string> = { upload_phase: "finish", video_id: videoId };
    if (entry.kind === "reel_scheduled") {
      const when = schedule(entry.content.scheduled_publish_time);
      Object.assign(params, { video_state: "SCHEDULED", scheduled_publish_time: String(when),
        description: entry.content.description ?? "" });
    }
    entry.blocked = true; reels.set(videoId, entry);
    if (entry.kind === "reel_scheduled" && entry.content.cover_url) {
      const bytes = cover ?? await deps.loadCover(entry.content.cover_url);
      if (sha256(bytes) !== entry.coverHash) throw fail("cover_fetch", "cover_changed");
      await deps.uploadCover(videoId, bytes, token);
    }
    entry.submitted = true; reels.set(videoId, entry);
    const edge = entry.kind === "video_story" ? "video_stories" : "video_reels";
    const done = await call(entry.kind === "video_story" ? "facebook_story" : "facebook_finish", "POST",
      `/${entry.owner}/${edge}`, params, token);
    if (done.success !== true) throw new PlusFailure("facebook_finish", "finish_not_confirmed", true);
    return result({ status: entry.kind === "video_story" ? "story_submitted" : "reel_scheduled",
      page_id: entry.owner, video_id: videoId, ...(done.post_id ? { post_id: String(done.post_id) } : {}),
      ...(params.scheduled_publish_time ? { scheduled_publish_time: Number(params.scheduled_publish_time),
        scheduled_utc: iso(Number(params.scheduled_publish_time)) } : {}),
      instruction: "Accepted by Meta. Confirm with get_facebook_video_upload_status before reporting it live." });
  }
  async function startVideo(pageId: string, edge: "video_stories" | "video_reels", videoUrl: string,
    kind: VideoEntry["kind"], content: Record<string, any>, cover?: Uint8Array) {
    if (reels.size >= 1000) throw fail("state", "video_capacity_reached");
    const token = await pageToken(pageId);
    const started = await call("facebook_initialize", "POST", `/${pageId}/${edge}`, { upload_phase: "start" }, token);
    const videoId = idFrom(started, "facebook_initialize", "video_id");
    const entry: VideoEntry = { owner: pageId, kind, content, blocked: true, submitted: false,
      ...(cover ? { coverHash: sha256(cover) } : {}) };
    try {
      reels.set(videoId, entry);
      await deps.uploadVideo(String(started.upload_url), videoId, videoUrl, token);
      return await finishVideo(videoId, entry, token, cover);
    } catch (error) {
      entry.blocked = true;
      try { reels.set(videoId, entry); } catch {}
      return reconcileVideo(videoId, entry, error);
    }
  }

  server.tool("publish_facebook_video_story",
    "Publish one video as a Facebook Page Story (24 hours) from a public HTTPS URL. Preview first with ZERO Meta writes; explicit approval required. If Meta is still receiving the file, finish later with finish_facebook_video_upload.",
    videoStorySchema.shape, guarded(async raw => {
      const a = videoStorySchema.parse(raw);
      const preview = authorize(a, "facebook_video_story");
      if (preview) return preview;
      const { approval_token, confidence, ...content } = a;
      return startVideo(a.page_id, "video_stories", a.video_url, "video_story", content);
    }));

  server.tool("schedule_facebook_reel",
    "Schedule a PUBLIC Facebook Page Reel 10 minutes to 30 days ahead with exact description and optional cover. Preview first with ZERO Meta writes; explicit approval required. If Meta is still receiving the file, finish later with finish_facebook_video_upload. For immediate Reels use publish_facebook_reel.",
    scheduledReelSchema.shape, guarded(async raw => {
      const a = scheduledReelSchema.parse(raw);
      const when = schedule(a.scheduled_publish_time);
      const preview = authorize({ ...a, scheduled_unix: when, scheduled_utc: iso(when) }, "facebook_scheduled_reel");
      if (preview) return preview;
      const cover = a.cover_url ? await deps.loadCover(a.cover_url) : undefined;
      const { approval_token, confidence, ...content } = a;
      return startVideo(a.page_id, "video_reels", a.video_url, "reel_scheduled", content, cover);
    }));

  server.tool("get_facebook_video_upload_status",
    "Read upload, processing and publishing phases of a Facebook Video Story or scheduled Reel started by these tools. Read-only.",
    videoIdSchema.shape, guarded(async raw => {
      const a = videoIdSchema.parse(raw);
      const entry = trackedVideo(a.page_id, a.video_id);
      const token = await pageToken(a.page_id);
      const st = phases(await call("facebook_status", "GET", `/${a.video_id}`, { fields: "status" }, token));
      return result({ page_id: a.page_id, video_id: a.video_id, kind: entry.kind, ...st,
        submitted: entry.submitted, mutation_blocked: entry.blocked });
    }));

  server.tool("finish_facebook_video_upload",
    "Finish the SAME pending Facebook Video Story or scheduled Reel (original content, cover and time). First call previews; fresh explicit approval required. Never re-uploads or accepts foreign videos.",
    videoFinishSchema.shape, guarded(async raw => {
      const a = videoFinishSchema.parse(raw);
      const entry = trackedVideo(a.page_id, a.video_id);
      if (entry.blocked || entry.submitted) throw fail("state", "video_requires_reconciliation");
      const preview = authorize({ ...a, kind: entry.kind, video: entry.content }, "facebook_video_finish");
      if (preview) return preview;
      const release = state.claim("reels", a.video_id);
      try {
        const current = trackedVideo(a.page_id, a.video_id);
        if (current.blocked || current.submitted) throw fail("state", "video_requires_reconciliation");
        current.blocked = true; reels.set(a.video_id, current);
        const token = await pageToken(a.page_id);
        try { return await finishVideo(a.video_id, current, token); }
        catch (error) { return reconcileVideo(a.video_id, current, error); }
      } finally { release(); }
    }));
}

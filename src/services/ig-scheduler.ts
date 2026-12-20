import { createHash, randomBytes } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Server-side Instagram scheduling. Meta's Instagram API has no native scheduled publish, so this
// server holds approved jobs in a private store and a background worker (ig-scheduler-worker.ts)
// creates the container shortly before go-time and publishes it at go-time.
// Safety model: the human approves exact content + time once when scheduling (tools layer);
// the worker never retries an ambiguous publish, never posts late beyond a grace window and
// never logs tokens, captions or media URLs. Dependency-free on purpose (node builtins only).

export type GraphRequest = (method: "GET" | "POST", path: string,
  params?: Record<string, string>) => Promise<Record<string, any>>;
export type UserTag = { username: string; x: number; y: number };
export type ScheduledItem = { media_type: "IMAGE" | "VIDEO"; media_url: string; alt_text?: string; user_tags?: UserTag[] };
export type ScheduledContent = {
  post_type: "IMAGE" | "REELS" | "CAROUSEL";
  media_url?: string;
  items?: ScheduledItem[];
  caption: string;
  alt_text?: string;
  user_tags?: UserTag[];
  location_id?: string;
  collaborators?: string[];
  share_to_feed?: boolean;
  cover_url?: string;
  thumb_offset?: number;
  audio_name?: string;
};
export type JobState = "scheduled" | "preparing" | "children_processing" | "processing" | "ready" |
  "publishing" | "published" | "failed" | "missed" | "cancelled" | "needs_reconciliation";
export type JobFailure = { stage: string; code: string; meta_code?: number; meta_subcode?: number; http_status?: number };
export type ScheduledJob = {
  id: string;
  ig_account_id: string;
  ig_username: string | null;
  content: ScheduledContent;
  publish_at: number;
  prepare_at: number;
  created_at: number;
  updated_at: number;
  state: JobState;
  prep_attempts: number;
  upload_now?: boolean;
  children?: string[];
  creation_id?: string;
  media_id?: string;
  permalink?: string | null;
  failure?: JobFailure;
  history: { at: number; state: JobState }[];
};
export type ScheduleStore = {
  durable: boolean;
  get(id: string): ScheduledJob | undefined;
  put(job: ScheduledJob): void;
  list(): ScheduledJob[];
  claim(id: string): () => void;
  heartbeat(nowMs: number): void;
  lastHeartbeat(): number | null;
};

export const TERMINAL_STATES: ReadonlySet<JobState> = new Set<JobState>(
  ["published", "failed", "missed", "cancelled", "needs_reconciliation"]);
export const MAX_ACTIVE_JOBS = 500;
const JOB_ID = /^[a-f0-9]{48}$/;
const STALE_LOCK_MS = 15 * 60 * 1000;

export function schedulerFailure(stage: string, code: string, meta: Partial<JobFailure> = {}): Error {
  return Object.assign(new Error(code), { stage, code, ...meta });
}
export function safeJobFailure(error: unknown, fallbackStage = "internal"): JobFailure {
  const e = error as any;
  const out: JobFailure = {
    stage: typeof e?.stage === "string" ? e.stage : fallbackStage,
    code: typeof e?.code === "string" && /^[a-z0-9_]{1,64}$/.test(e.code) ? e.code : "unclassified_failure",
  };
  for (const key of ["meta_code", "meta_subcode", "http_status"] as const)
    if (typeof e?.[key] === "number" && Number.isSafeInteger(e[key]) && e[key] >= 0) out[key] = e[key];
  return out;
}
export function newJobId(): string { return randomBytes(24).toString("hex"); }

// Returns unix seconds, or a fixed failure code string.
export function parsePublishTime(value: number | string, nowMs: number, minSeconds = 600, maxDays = 30): number | string {
  let seconds: number;
  if (typeof value === "number" || /^\d+$/.test(String(value).trim())) {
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
  if (seconds < nowSeconds + minSeconds) return "schedule_time_too_soon";
  if (seconds > nowSeconds + maxDays * 86400) return "schedule_time_too_far";
  return seconds;
}

// ── Graph transport (credentials only in the Authorization header, no retries) ──
export function createGraphRequest(token: string | undefined = process.env.META_ADS_ACCESS_TOKEN): GraphRequest {
  return async (method, path, params = {}) => {
    if (!token) throw schedulerFailure("config", "missing_access_token");
    if (!/^\/\d{1,64}(?:\/[a-z_]{1,40})?$/.test(path)) throw schedulerFailure("validation", "invalid_graph_path");
    const url = new URL(`https://graph.facebook.com/v26.0${path}`);
    if (method === "GET") url.search = new URLSearchParams(params).toString();
    let response!: Response;
    let data!: Record<string, any>;
    try {
      response = await fetch(url, {
        method, redirect: "error",
        headers: { Authorization: `Bearer ${token}`,
          ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
        ...(method === "POST" ? { body: new URLSearchParams(params) } : {}),
        signal: AbortSignal.timeout(30000),
      });
      data = await response.json() as Record<string, any>;
    } catch {
      throw schedulerFailure("meta_graph", "transport_or_response_failed");
    }
    if (!response.ok || data?.error) {
      const meta: Partial<JobFailure> = { http_status: response.status };
      if (Number.isSafeInteger(data?.error?.code)) meta.meta_code = data.error.code;
      if (Number.isSafeInteger(data?.error?.error_subcode)) meta.meta_subcode = data.error.error_subcode;
      throw schedulerFailure("meta_graph", "meta_rejected", meta);
    }
    return data;
  };
}

// ── Stores ──────────────────────────────────────────────────────────────────
export function createMemoryScheduleStore(): ScheduleStore {
  const jobs = new Map<string, string>();
  const locks = new Set<string>();
  let beat: number | null = null;
  return {
    durable: false,
    get(id) { const raw = jobs.get(id); return raw ? JSON.parse(raw) : undefined; },
    put(job) { jobs.set(job.id, JSON.stringify(job)); },
    list() { return [...jobs.values()].map(raw => JSON.parse(raw)); },
    claim(id) {
      if (locks.has(id)) throw schedulerFailure("state", "job_locked");
      locks.add(id);
      let released = false;
      return () => { if (!released) { released = true; locks.delete(id); } };
    },
    heartbeat(nowMs) { beat = nowMs; },
    lastHeartbeat() { return beat; },
  };
}

// META_SCHEDULE_DIR should point at a mounted Railway volume so jobs survive redeploys.
// Without it the store lives in the container's tmp dir (lost on redeploy) and reports durable=false.
export function defaultScheduleLocation(): { root: string; durable: boolean } {
  const base = process.env.META_SCHEDULE_DIR;
  if (base && base.trim()) return { root: join(base.trim(), "ig-schedule"), durable: true };
  return { root: join(tmpdir(), "meta-ig-schedule"), durable: false };
}

export function createFileScheduleStore(location = defaultScheduleLocation()): ScheduleStore {
  const { root, durable } = location;
  try { mkdirSync(root, { recursive: true, mode: 0o700 }); }
  catch (error: any) { if (error?.code !== "EEXIST") throw schedulerFailure("state", "schedule_store_unavailable"); }
  const dir = lstatSync(root);
  if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 0o077) !== 0 ||
    (process.getuid && dir.uid !== process.getuid()))
    throw schedulerFailure("state", "unsafe_schedule_directory");
  const file = (id: string, suffix: string) => {
    if (!JOB_ID.test(id)) throw schedulerFailure("state", "invalid_job_id");
    return join(root, `job.${id}.${suffix}`);
  };
  function readPrivate(path: string): any {
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 1024 * 1024 || (info.mode & 0o077) !== 0)
        throw schedulerFailure("state", "unsafe_schedule_record");
      return JSON.parse(readFileSync(fd, "utf8"));
    } catch (error: any) {
      if (error?.code === "ENOENT") return undefined;
      if (error?.stage) throw error;
      throw schedulerFailure("state", "schedule_read_failed");
    } finally { if (fd !== undefined) closeSync(fd); }
  }
  function writePrivate(path: string, value: unknown) {
    const data = JSON.stringify(value);
    if (Buffer.byteLength(data) > 1024 * 1024) throw schedulerFailure("state", "schedule_record_too_large");
    const temp = `${path}.${randomBytes(12).toString("hex")}.tmp`;
    let fd: number | undefined;
    try {
      fd = openSync(temp, "wx", 0o600); writeFileSync(fd, data); closeSync(fd); fd = undefined;
      renameSync(temp, path);
    } catch { throw schedulerFailure("state", "schedule_write_failed"); }
    finally {
      if (fd !== undefined) closeSync(fd);
      try { unlinkSync(temp); } catch {}
    }
  }
  return {
    durable,
    get(id) { return readPrivate(file(id, "json")); },
    put(job) { writePrivate(file(job.id, "json"), job); },
    list() {
      const out: ScheduledJob[] = [];
      for (const name of readdirSync(root)) {
        const m = /^job\.([a-f0-9]{48})\.json$/.exec(name);
        if (!m) continue;
        try { const job = readPrivate(join(root, name)); if (job) out.push(job); } catch {}
      }
      return out.sort((a, b) => a.publish_at - b.publish_at);
    },
    claim(id) {
      const lock = file(id, "lock");
      const take = () => { const fd = openSync(lock, "wx", 0o600); closeSync(fd); };
      try { take(); }
      catch {
        // A crashed holder leaves its lock behind. Break it only when clearly stale; the job's
        // persisted state (e.g. "publishing") then decides whether reconciliation is required.
        let stale = false;
        try { stale = Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS; } catch {}
        if (!stale) throw schedulerFailure("state", "job_locked");
        try { unlinkSync(lock); take(); } catch { throw schedulerFailure("state", "job_locked"); }
      }
      let released = false;
      return () => { if (!released) { released = true; try { unlinkSync(lock); } catch {} } };
    },
    heartbeat(nowMs) { try { writePrivate(join(root, "worker.heartbeat.json"), { at: nowMs }); } catch {} },
    lastHeartbeat() {
      try { const v = readPrivate(join(root, "worker.heartbeat.json")); return typeof v?.at === "number" ? v.at : null; }
      catch { return null; }
    },
  };
}

// ── Worker ──────────────────────────────────────────────────────────────────
export type TickOptions = {
  lateGraceSeconds?: number;        // never publish more than this after go-time (worker was down)
  processingGraceSeconds?: number;  // give up if Meta still processes media this long after go-time
  log?: (event: Record<string, unknown>) => void;
};

function containerParams(c: ScheduledContent): Record<string, string> {
  const p: Record<string, string> = { caption: c.caption };
  if (c.post_type === "IMAGE") {
    p.image_url = String(c.media_url);
    if (c.alt_text) p.alt_text = c.alt_text;
    if (c.user_tags) p.user_tags = JSON.stringify(c.user_tags);
  } else if (c.post_type === "REELS") {
    Object.assign(p, { media_type: "REELS", video_url: String(c.media_url), share_to_feed: String(c.share_to_feed !== false) });
    if (c.cover_url) p.cover_url = c.cover_url;
    if (c.thumb_offset !== undefined) p.thumb_offset = String(c.thumb_offset);
    if (c.audio_name) p.audio_name = c.audio_name;
  }
  if (c.location_id) p.location_id = c.location_id;
  if (c.collaborators) p.collaborators = JSON.stringify(c.collaborators);
  return p;
}
function childParams(item: ScheduledItem): Record<string, string> {
  const p: Record<string, string> = { is_carousel_item: "true" };
  if (item.media_type === "IMAGE") {
    p.image_url = item.media_url;
    if (item.alt_text) p.alt_text = item.alt_text;
    if (item.user_tags) p.user_tags = JSON.stringify(item.user_tags);
  } else Object.assign(p, { media_type: "VIDEO", video_url: item.media_url });
  return p;
}
function idOf(data: Record<string, any>, stage: string): string {
  const v = String(data?.id ?? "");
  if (!/^\d{1,64}$/.test(v)) throw schedulerFailure(stage, "missing_id");
  return v;
}

export async function runSchedulerTick(store: ScheduleStore, request: GraphRequest, nowMs: number,
  options: TickOptions = {}): Promise<{ examined: number; changed: number }> {
  const lateGrace = options.lateGraceSeconds ?? 3600;
  const processingGrace = options.processingGraceSeconds ?? 3600;
  const log = options.log ?? (() => {});
  const now = Math.floor(nowMs / 1000);
  store.heartbeat(nowMs);
  let examined = 0, changed = 0;

  function move(job: ScheduledJob, state: JobState, extra: Partial<ScheduledJob> = {}) {
    Object.assign(job, extra, { state, updated_at: now });
    job.history = [...(job.history ?? []), { at: now, state }].slice(-30);
    store.put(job);
    changed++;
    log({ event: "ig_schedule_state", job_id: job.id, state, ...(job.failure && TERMINAL_STATES.has(state) ? { failure: job.failure } : {}) });
  }
  async function status(creation: string): Promise<string> {
    const data = await request("GET", `/${creation}`, { fields: "status_code" });
    const s = String(data?.status_code ?? "");
    return /^(?:FINISHED|IN_PROGRESS|ERROR|EXPIRED|PUBLISHED)$/.test(s) ? s : "UNKNOWN";
  }
  function overdue(job: ScheduledJob, grace: number) { return now > job.publish_at + grace; }

  async function step(job: ScheduledJob): Promise<void> {
    // A claimable job left mid-write means the previous worker died there.
    if (job.state === "publishing")
      return move(job, "needs_reconciliation", { failure: { stage: "instagram_publish", code: "interrupted_publish" } });
    if (job.state === "preparing") {
      // Unpublished containers are harmless and expire, so re-preparing is safe (bounded).
      if (job.prep_attempts >= 3)
        return move(job, "failed", { failure: { stage: "instagram_container_create", code: "prepare_interrupted_repeatedly" } });
      move(job, "scheduled", { children: undefined, creation_id: undefined });
    }

    if (job.state === "scheduled") {
      if (overdue(job, lateGrace)) return move(job, "missed", { failure: { stage: "worker", code: "missed_publish_window" } });
      if (now < job.prepare_at) return;
      move(job, "preparing", { prep_attempts: (job.prep_attempts ?? 0) + 1 });
      try {
        if (job.content.post_type === "CAROUSEL") {
          const children: string[] = [];
          for (const item of job.content.items ?? []) {
            children.push(idOf(await request("POST", `/${job.ig_account_id}/media`, childParams(item)), "instagram_container_create"));
            job.children = [...children]; store.put(job);
          }
          move(job, "children_processing", { children });
        } else {
          const creation = idOf(await request("POST", `/${job.ig_account_id}/media`, containerParams(job.content)), "instagram_container_create");
          move(job, "processing", { creation_id: creation });
        }
      } catch (error) {
        return move(job, "failed", { failure: safeJobFailure(error, "instagram_container_create") });
      }
    }

    if (job.state === "children_processing") {
      let waiting = false;
      for (const child of job.children ?? []) {
        const s = await status(child);
        if (s === "ERROR" || s === "EXPIRED")
          return move(job, "failed", { failure: { stage: "instagram_status", code: "carousel_item_failed" } });
        if (s !== "FINISHED") waiting = true;
      }
      if (waiting) {
        if (overdue(job, processingGrace)) move(job, "failed", { failure: { stage: "instagram_status", code: "processing_timeout" } });
        return;
      }
      try {
        const params: Record<string, string> = { media_type: "CAROUSEL", children: (job.children ?? []).join(","), caption: job.content.caption };
        if (job.content.location_id) params.location_id = job.content.location_id;
        if (job.content.collaborators) params.collaborators = JSON.stringify(job.content.collaborators);
        const parent = idOf(await request("POST", `/${job.ig_account_id}/media`, params), "instagram_container_create");
        move(job, "processing", { creation_id: parent });
      } catch (error) {
        return move(job, "failed", { failure: safeJobFailure(error, "instagram_container_create") });
      }
    }

    if (job.state === "processing") {
      const s = await status(String(job.creation_id));
      if (s === "ERROR" || s === "EXPIRED")
        return move(job, "failed", { failure: { stage: "instagram_status", code: s === "ERROR" ? "media_processing_failed" : "container_expired" } });
      if (s !== "FINISHED") {
        if (overdue(job, processingGrace)) move(job, "failed", { failure: { stage: "instagram_status", code: "processing_timeout" } });
        return;
      }
      move(job, "ready");
    }

    if (job.state === "ready") {
      if (now < job.publish_at) return;
      if (overdue(job, lateGrace)) return move(job, "missed", { failure: { stage: "worker", code: "missed_publish_window" } });
      const s = await status(String(job.creation_id));
      if (s === "EXPIRED" || s === "ERROR")
        return move(job, "failed", { failure: { stage: "instagram_status", code: "container_expired" } });
      if (s === "PUBLISHED")
        return move(job, "needs_reconciliation", { failure: { stage: "instagram_status", code: "container_already_published" } });
      // Best-effort daily quota guard; an unreadable quota does not block publishing.
      try {
        const q = await request("GET", `/${job.ig_account_id}/content_publishing_limit`, { fields: "config,quota_usage" });
        const row = Array.isArray(q?.data) ? q.data[0] : undefined;
        const used = Number(row?.quota_usage), total = Number(row?.config?.quota_total);
        if (Number.isFinite(used) && Number.isFinite(total) && total > 0 && used >= total)
          return move(job, "failed", { failure: { stage: "instagram_quota", code: "publishing_limit_reached" } });
      } catch {}
      // Persist BEFORE the write: a crash or timeout must never replay a possibly successful post.
      move(job, "publishing");
      let media!: string;
      try {
        media = idOf(await request("POST", `/${job.ig_account_id}/media_publish`, { creation_id: String(job.creation_id) }), "instagram_publish");
      } catch (error) {
        const failure = safeJobFailure(error, "instagram_publish");
        // A clean Meta rejection means nothing went live; anything else is ambiguous.
        return move(job, failure.code === "meta_rejected" ? "failed" : "needs_reconciliation", { failure });
      }
      let permalink: string | null = null;
      try {
        const m = await request("GET", `/${media}`, { fields: "id,permalink" });
        permalink = typeof m?.permalink === "string" ? m.permalink : null;
      } catch {}
      move(job, "published", { media_id: media, permalink, failure: undefined });
    }
  }

  for (const snapshot of store.list()) {
    if (TERMINAL_STATES.has(snapshot.state)) continue;
    examined++;
    let release: (() => void) | undefined;
    try { release = store.claim(snapshot.id); } catch { continue; }
    try {
      const job = store.get(snapshot.id);
      if (!job || TERMINAL_STATES.has(job.state)) continue;
      await step(job);
    } catch (error) {
      log({ event: "ig_schedule_tick_error", job_id: snapshot.id, failure: safeJobFailure(error) });
    } finally { release?.(); }
  }
  return { examined, changed };
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

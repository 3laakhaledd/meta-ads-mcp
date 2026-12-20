# Instagram scheduling (server-side)

Meta's Instagram API has no native scheduled publishing (Facebook Pages do, via `schedule_facebook_post`).
This server fills the gap: an approved job is stored server-side and a background worker publishes it.

## Tools
| Tool | What it does |
| --- | --- |
| `schedule_instagram_post` | IMAGE, REELS or CAROUSEL, 10 min to 30 days ahead. Preview first (zero Meta writes), one explicit approval binds exact content **and** time. |
| `list_instagram_scheduled_posts` | Active jobs (+ finished with `include_finished`), worker heartbeat, store durability. Read-only. |
| `reschedule_instagram_post` | New time, only before upload starts. Preview + approval. |
| `cancel_instagram_scheduled_post` | Any job not yet publishing. Uploaded media simply expires. Preview + approval. |

## How a job runs
1. `scheduled` → at go-time minus `IG_SCHEDULE_PREP_LEAD_SECONDS` (default 900) the worker creates the container(s).
   With `upload_now=true` it uploads immediately (for short-lived media URLs; go-time must be within 23h, Instagram containers expire after 24h).
2. `processing` / `children_processing` → waits for Meta to finish processing (carousels: children first, then the parent).
3. `ready` → at go-time: checks the container, checks the 24h publishing quota, marks `publishing` **before** calling `media_publish`.
4. `published` (media ID + permalink) · `failed` (clean Meta rejection / processing error / timeout) · `missed` (worker was down more than 1h past go-time; never posts late) · `needs_reconciliation` (ambiguous publish; never retried, check Instagram manually) · `cancelled`.

## Railway setup (required for durability)
1. Add a **Volume** to the service, mount path `/data`.
2. Set `META_SCHEDULE_DIR=/data`.
3. Keep **one replica** (the worker and file store are per container).
4. Optional: `IG_SCHEDULE_PREP_LEAD_SECONDS` (300-7200), `IG_SCHEDULER_DISABLED=1` to turn the worker off.

Without `META_SCHEDULE_DIR`, jobs live in the container tmp dir and are lost on redeploy; the tools then return `store_durable: false` and a warning.

Scheduled posts live on this server, so they do not appear in Meta Business Suite's planner.

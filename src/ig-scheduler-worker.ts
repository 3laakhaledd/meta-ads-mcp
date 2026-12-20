#!/usr/bin/env node
// Background worker for server-side Instagram scheduling. Started by railway-http.mjs next to the
// MCP bridge (one per container). Ticks every minute; logs only job IDs, states and numeric codes.
import { createFileScheduleStore, createGraphRequest, runSchedulerTick } from "./services/ig-scheduler.js";

if (!process.env.META_ADS_ACCESS_TOKEN) {
  console.error(JSON.stringify({ event: "ig_scheduler_disabled", reason: "missing_access_token" }));
  process.exit(0);
}
const store = createFileScheduleStore();
const request = createGraphRequest();
const log = (event: Record<string, unknown>) => console.log(JSON.stringify(event));
log({ event: "ig_scheduler_started", store_durable: store.durable });
if (!store.durable) log({ event: "ig_scheduler_warning", reason: "META_SCHEDULE_DIR not set; jobs are lost on redeploy" });

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try { await runSchedulerTick(store, request, Date.now(), { log }); }
  catch { log({ event: "ig_scheduler_tick_failed" }); }
  finally { running = false; }
}
const timer = setInterval(tick, 60000);
void tick();
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => { clearInterval(timer); setTimeout(() => process.exit(0), running ? 20000 : 0).unref(); });

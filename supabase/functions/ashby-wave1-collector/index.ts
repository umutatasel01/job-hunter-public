// Wave 1 (6 Ashby boards) manual production collector.
// Zero paid/external actors. No Cron, no PII/secret logging, hash-delta observation guard.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const WAVE_1_BOARDS = [
  { company: "Bigger Games", slug: "biggergames" },
  { company: "IdeaSoft", slug: "ideasoft" },
  { company: "Codeway", slug: "codeway" },
  { company: "Photoroom", slug: "photoroom" },
  { company: "Zapier", slug: "zapier" },
  { company: "Good Job Games", slug: "good-job-games" },
] as const;

const RUN_PREFIX = "ashby-wave1-v1:";
const NONCE_KEY = "wave1_manual_nonce";

const jsonResponse = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

async function sha256Hex(value: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  if (!a || !b || a.length < 32 || a.length > 160 || b.length < 32 || b.length > 160) return false;
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

function normText(value: unknown): string {
  return String(value ?? "").normalize("NFKD").replace(/ı/g, "i").replace(/İ/g, "i")
    .replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function isEligibleLocation(location: string): boolean {
  const loc = normText(location).replace(/[^a-z0-9]/g, "");
  if (loc.includes("istanbul")) return true;
  const isRemote = loc.includes("remote") || loc.includes("uzaktan");
  const allowsTr = ["turkey", "turkiye", "worldwide", "anywhereintheworld", "dunyageneli"].some((t) => loc.includes(t));
  return isRemote && allowsTr;
}

function isFreshRevision(revision: string): boolean {
  const m = String(revision || "").trim().match(/^(\d{4})-/);
  return !m || Number(m[1]) >= 2025;
}

function isEligibleRole(title: string, department: string): boolean {
  const t = normText(`${title} ${department}`);
  const studentPattern = /\b(intern(ship)?s?|staj\w*|smart start|working student|part.?time|trainee\w*|graduate program\w*|career days|gelisim program\w*|case competition|vaka yaris\w*)\b/;
  if (!studentPattern.test(normText(title))) return false;
  if (/\b20(?:0\d|1\d|2[0-5])\b/.test(title)) return false;
  if (/\b(accounting|accountant|muhasebe\w*|audit\w*|denetim\w*|fp&a|treasury|hazine|tax|vergi|payroll|bordro|talent acquisition|legal|hukuk|videographer|web design|design internship|software engineer\w*|backend|frontend|devops|qa engineer\w*|full.?stack)\b|\/\s*design\b/.test(t)) {
    return false;
  }
  const financeOrHr = /\b(financ(e|ial)|finans\w*|hr|human resources|insan kaynaklari|people experience|people operations)\b/;
  const targetBusiness = /\b(product|urun|growth|buyume|marketing|pazarlama|strategy|strateji|consulting|danismanlik|commercial|ticari|business development|is gelistirme|supply chain|tedarik|operations|operasyon|analytics|analitik|pricing|fiyatlandirma|revenue|customer|cx|brand|marka|category|e.?commerce|project|digital)\b/;
  if (financeOrHr.test(t) && !targetBusiness.test(t)) return false;
  return true;
}

function assessGraduation(text: string): { status: string; manual_review_required: boolean } {
  const t = normText(text);
  const years = new Set(t.match(/20(?:2[4-9]|3[0-1])/g) || []);
  const strict = /\b(only|yalnizca|must graduate|mezuniyet sarti)\b/.test(t);
  if (strict && years.size > 0 && !years.has("2028") && /(graduat|mezun)/.test(t)) {
    return { status: "conflict", manual_review_required: true };
  }
  if (years.has("2028") && /(business administration|isletme)/.test(t) && /(graduat|mezun)/.test(t)) {
    return { status: "compatible", manual_review_required: false };
  }
  return { status: "uncertain", manual_review_required: true };
}

function safeAshbyUrl(value: unknown): string | null {
  try {
    const u = new URL(String(value || ""));
    if (u.protocol !== "https:" || u.hostname !== "jobs.ashbyhq.com" || u.username || u.password) return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

async function db(path: string, body?: unknown, method?: string): Promise<unknown> {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("db_config");
  const res = await fetch(`${url}/rest/v1/${path}`, {
    method: method || (body !== undefined ? "POST" : "GET"),
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    if (res.status === 409) throw new Error("conflict");
    throw new Error(`db_http_${res.status}`);
  }
  const txt = await res.text();
  return txt ? JSON.parse(txt) : null;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405);

  // Verify authorization via either configured Edge secret OR one-time DB nonce (consumed immediately).
  const headerToken = req.headers.get("x-wave1-token") || "";
  const envSecret = Deno.env.get("ASHBY_WAVE1_TOKEN") || "";
  let authorized = false;
  let usedNonce = false;
  if (envSecret && await constantTimeEqual(headerToken, envSecret)) {
    authorized = true;
  } else if (headerToken.length >= 32) {
    const rows = (await db(`radar_settings?select=key,value&key=eq.${NONCE_KEY}`)) as Array<{ value: unknown }>;
    const stored = typeof rows?.[0]?.value === "string" ? rows[0].value : "";
    if (stored && await constantTimeEqual(headerToken, stored)) {
      authorized = true;
      usedNonce = true;
    }
  }
  if (!authorized) return jsonResponse({ error: "unauthorized" }, 401);

  let slot: number;
  try {
    const rawBody = await req.text();
    if (rawBody.length > 200) return jsonResponse({ error: "invalid_body" }, 400);
    slot = Number(JSON.parse(rawBody)?.run);
  } catch {
    return jsonResponse({ error: "invalid_body" }, 400);
  }
  if (slot !== 1 && slot !== 2) return jsonResponse({ error: "invalid_run_slot" }, 400);

  // Consume one-time nonce immediately so it can never be replayed.
  if (usedNonce) {
    await db(`radar_settings?key=eq.${NONCE_KEY}`, undefined, "DELETE").catch(() => {});
  }

  const runKey = `${RUN_PREFIX}${slot}`;
  const existingRun = (await db(
    `radar_collection_runs?select=id,state,returned_count,accepted_count,metrics&idempotency_key=eq.${encodeURIComponent(runKey)}`,
  )) as Array<Record<string, unknown>>;
  if (existingRun.length) return jsonResponse({ replay: true, run: existingRun[0] });

  if (slot === 2) {
    const first = (await db(
      `radar_collection_runs?select=id,state&idempotency_key=eq.${encodeURIComponent(RUN_PREFIX + "1")}`,
    )) as Array<{ state: string }>;
    if (first[0]?.state !== "succeeded" && first[0]?.state !== "partial") {
      return jsonResponse({ error: "run_1_required" }, 409);
    }
  }

  const now = new Date().toISOString();
  const [run] = (await db("radar_collection_runs?select=id", {
    source_id: "ashby",
    idempotency_key: runKey,
    scheduled_for: now,
    started_at: now,
    state: "running",
    reserved_cost_usd: 0,
  })) as Array<{ id: string }>;

  try {
    // Load existing radar_jobs hashes & applied/dismissed decisions to enforce hash-delta & applied suppression.
    const existingJobs = (await db("radar_jobs?select=id,identity_key,source_claims")) as Array<{
      id: string;
      identity_key: string;
      source_claims: Record<string, unknown> | null;
    }>;
    const byIdentity = new Map(existingJobs.map((j) => [j.identity_key, j]));

    const boardSummaries: Array<Record<string, unknown>> = [];
    const itemsToIngest: Array<Record<string, unknown>> = [];
    const unchangedIds: string[] = [];
    let totalRaw = 0;
    let totalEligible = 0;
    let totalUnchangedSkipped = 0;
    let totalManualGradQueue = 0;
    let failedBoards = 0;

    for (const board of WAVE_1_BOARDS) {
      const boardUrl = `https://api.ashbyhq.com/posting-api/job-board/${board.slug}`;
      try {
        const res = await fetch(boardUrl, {
          method: "GET",
          redirect: "error",
          headers: { Accept: "application/json", "User-Agent": "JobHunterWave1/1.0 (official public ATS check)" },
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) throw new Error(`http_${res.status}`);
        const data = await res.json();
        if (!Array.isArray(data?.jobs)) throw new Error("bad_schema");

        let boardEligible = 0;
        let boardNewOrUpdated = 0;
        let boardUnchanged = 0;
        totalRaw += data.jobs.length;

        for (const raw of data.jobs) {
          if (raw?.isListed === false) continue;
          const jobUrl = safeAshbyUrl(raw?.jobUrl);
          const title = String(raw?.title || "").replace(/\s+/g, " ").trim();
          const baseLoc = String(raw?.location || "").trim();
          const location = raw?.isRemote && !/remote/i.test(baseLoc) ? `${baseLoc ? baseLoc + ", " : ""}Remote` : baseLoc;
          const department = String(raw?.department || raw?.team || "").trim();
          const revision = String(raw?.updatedAt || raw?.publishedAt || "");
          if (!jobUrl || !title) continue;
          if (!isFreshRevision(revision) || !isEligibleRole(title, department) || !isEligibleLocation(location)) continue;

          boardEligible++;
          totalEligible++;
          const grad = assessGraduation(title);
          if (grad.manual_review_required) totalManualGradQueue++;

          const providerJobId = new URL(jobUrl).pathname.replace(/\/+$/, "").split("/").pop() || "";
          const identity = `ats:${jobUrl}`;
          const wave1Hash = await sha256Hex(JSON.stringify({ title, company: board.company, location, apply_url: jobUrl, department }));
          const prev = byIdentity.get(identity);
          const prevHash = typeof prev?.source_claims?.wave1_hash === "string" ? prev.source_claims.wave1_hash : "";

          if (prev && prevHash === wave1Hash) {
            boardUnchanged++;
            totalUnchangedSkipped++;
            unchangedIds.push(prev.id);
            continue;
          }

          boardNewOrUpdated++;
          itemsToIngest.push({
            job: {
              identity_key: identity,
              title,
              company: board.company,
              location,
              work_type: raw?.isRemote ? "remote" : "on-site",
              source_url: jobUrl,
              apply_url: jobUrl,
              description: "",
              published_at: revision && !Number.isNaN(Date.parse(revision)) ? new Date(revision).toISOString() : null,
              source_claims: {
                wave: "ashby-wave1-v1",
                board_slug: board.slug,
                department,
                wave1_hash: wave1Hash,
                graduation_status: grad.status,
                manual_review_required: grad.manual_review_required,
              },
            },
            provider_job_id: providerJobId,
            raw: { id: providerJobId, title, location, department, jobUrl, wave1_hash: wave1Hash },
          });
        }

        boardSummaries.push({
          company: board.company,
          slug: board.slug,
          status: "ok",
          raw_count: data.jobs.length,
          eligible_count: boardEligible,
          new_or_updated: boardNewOrUpdated,
          unchanged_skipped: boardUnchanged,
        });
      } catch (err) {
        failedBoards++;
        boardSummaries.push({
          company: board.company,
          slug: board.slug,
          status: "error",
          error: err instanceof Error ? err.message.slice(0, 60) : "board_error",
        });
      }
    }

    // Touch last_seen_at on unchanged jobs WITHOUT inserting duplicate observations.
    for (const id of unchangedIds) {
      await db(`radar_jobs?id=eq.${encodeURIComponent(id)}`, { last_seen_at: new Date().toISOString() }, "PATCH");
    }

    const finalState = failedBoards === 0 ? "succeeded" : (failedBoards < WAVE_1_BOARDS.length ? "partial" : "failed");
    if (finalState === "failed") {
      await db(`radar_collection_runs?id=eq.${run.id}`, {
        state: "failed",
        error_code: "all_boards_failed",
        metrics: { wave: "ashby-wave1-v1", slot, boards: boardSummaries },
        completed_at: new Date().toISOString(),
      }, "PATCH");
      return jsonResponse({ error: "all_boards_failed", boards: boardSummaries }, 502);
    }

    const metrics = {
      wave: "ashby-wave1-v1",
      slot,
      boards_total: WAVE_1_BOARDS.length,
      boards_failed: failedBoards,
      paid_calls: 0,
      raw_total: totalRaw,
      eligible_total: totalEligible,
      ingested_new_or_updated: itemsToIngest.length,
      unchanged_skipped_observations: totalUnchangedSkipped,
      manual_graduation_queue: totalManualGradQueue,
      boards: boardSummaries,
    };

    const receipt = await db("rpc/radar_ingest_run", {
      p_run_id: run.id,
      p_items: itemsToIngest,
      p_returned: totalRaw,
      p_state: finalState,
      p_cost: 0,
      p_metrics: metrics,
    });

    return jsonResponse({ run: slot, state: finalState, receipt, metrics });
  } catch {
    await db(`radar_collection_runs?id=eq.${run.id}&state=eq.running`, {
      state: "failed",
      error_code: "wave1_runtime_error",
      completed_at: new Date().toISOString(),
    }, "PATCH").catch(() => {});
    return jsonResponse({ error: "wave1_failed" }, 502);
  }
});

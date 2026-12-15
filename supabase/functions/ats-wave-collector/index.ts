// Hardened multi-wave official public ATS collector (Waves 1-4: all 31 official free ATS boards).
// Security controls:
// - Vault S2S secret verification (constant-time SHA-256; rejects single-use nonces in cron mode)
// - PostgreSQL advisory lock + concurrency guard
// - Free-tier quota, cost & failure circuit breaker (cron mode fails closed when cron_enabled=false)
// - Per-board timeout, single 429/5xx backoff, source-level error isolation
// - Content-hash delta guard (0 new observations for unchanged jobs) & applied/dismissed suppression
// - Zero paid/external actors, zero PII or secrets in logs.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

type Board = { company: string; provider: string; slug: string; url?: string; careerUrl?: string };
type WaveDef = { sourceId: string; lockName: string; boards: readonly Board[] };

const WAVES: Record<string, WaveDef> = {
  wave1: {
    sourceId: "ashby",
    lockName: "collector_wave1_ashby",
    boards: [
      { company: "Bigger Games", provider: "ashby", slug: "biggergames" },
      { company: "IdeaSoft", provider: "ashby", slug: "ideasoft" },
      { company: "Codeway", provider: "ashby", slug: "codeway" },
      { company: "Photoroom", provider: "ashby", slug: "photoroom" },
      { company: "Zapier", provider: "ashby", slug: "zapier" },
      { company: "Good Job Games", provider: "ashby", slug: "good-job-games" },
    ],
  },
  wave2: {
    sourceId: "greenhouse",
    lockName: "collector_wave2_greenhouse",
    boards: [
      { company: "Sezzle", provider: "greenhouse", slug: "sezzle" },
      { company: "Appier", provider: "greenhouse", slug: "appier" },
      { company: "Braze", provider: "greenhouse", slug: "braze" },
      { company: "Coursera (+ Udemy)", provider: "greenhouse", slug: "coursera" },
      { company: "Gram Games", provider: "greenhouse", slug: "gramgamescareers" },
      { company: "Mixpanel", provider: "greenhouse", slug: "mixpanel" },
      { company: "Zynga Türkiye", provider: "greenhouse", slug: "zyngacareers" },
      { company: "Wolt", provider: "greenhouse", slug: "wolt" },
    ],
  },
  wave3a: {
    sourceId: "lever",
    lockName: "collector_wave3a_lever",
    boards: [
      { company: "Midas", provider: "lever", slug: "getmidas" },
      { company: "Trendyol", provider: "lever", slug: "trendyol" },
      { company: "Dream Games", provider: "lever", slug: "dreamgames" },
      { company: "Insider One", provider: "lever", slug: "insiderone" },
      { company: "Spyke Games", provider: "lever", slug: "spyke-games" },
      { company: "Picus Security", provider: "lever", slug: "picus" },
      { company: "Commencis", provider: "lever", slug: "commencis" },
    ],
  },
  wave3b: {
    sourceId: "smartrecruiters",
    lockName: "collector_wave3b_smartrecruiters",
    boards: [
      { company: "WordSmith Advertising", provider: "smartrecruiters", slug: "WordSmithAdvertising" },
      { company: "Bosch Türkiye", provider: "smartrecruiters_tr", slug: "BoschGroup" },
      { company: "Yemeksepeti (Delivery Hero)", provider: "smartrecruiters_tr", slug: "DeliveryHero" },
      { company: "Roland Berger Istanbul", provider: "smartrecruiters_tr", slug: "rolandberger" },
      { company: "AbbVie Türkiye", provider: "smartrecruiters_tr", slug: "AbbVie" },
    ],
  },
  wave4: {
    sourceId: "recruitee",
    lockName: "collector_wave4_other",
    boards: [
      { company: "Obilet", provider: "recruitee", slug: "obilet" },
      { company: "Paraşüt", provider: "recruitee", slug: "parasut" },
      { company: "Wingie Enuygun Group", provider: "workable", slug: "wingieenuygun" },
      { company: "Ace Games", provider: "workable", slug: "ace-games" },
      { company: "Fugo Games", provider: "breezy", slug: "fugo-games" },
    ],
  },
  wave5a: {
    sourceId: "greenhouse",
    lockName: "collector_wave5a_ashby_gh",
    boards: [
      { company: "Agave Games", provider: "ashby", slug: "agavegames" },
      { company: "Circle Games", provider: "ashby", slug: "circlegames" },
      { company: "fal.ai", provider: "ashby", slug: "fal-ai" },
      { company: "AppNation", provider: "ashby", slug: "appnation" },
      { company: "Flexport", provider: "greenhouse", slug: "flexport" },
      { company: "Medsien", provider: "greenhouse", slug: "medsien" },
      { company: "Cambly", provider: "ashby", slug: "cambly" },
      { company: "Canonical", provider: "greenhouse", slug: "canonical" },
      { company: "Pure Storage (Everpure)", provider: "greenhouse", slug: "purestorage" },
      { company: "Rollic Games (Take-Two)", provider: "greenhouse", slug: "taketwo" },
      { company: "microagi", provider: "ashby", slug: "microagi" },
    ],
  },
  wave5b: {
    sourceId: "lever",
    lockName: "collector_wave5b_lever",
    boards: [
      { company: "Cypher Games", provider: "lever", slug: "cypher-games" },
      { company: "Loop Games", provider: "lever", slug: "loopgames" },
      { company: "Intenseye", provider: "lever", slug: "intenseye" },
      { company: "Dataroid", provider: "lever", slug: "dataroid" },
      { company: "AppSamurai", provider: "lever", slug: "appsamurai" },
      { company: "iyzico", provider: "lever", slug: "iyzico" },
      { company: "Grand Games", provider: "lever", slug: "grand" },
      { company: "Ruby Games (Rovio)", provider: "lever", slug: "rovio-2" },
    ],
  },
  wave5c: {
    sourceId: "workable",
    lockName: "collector_wave5c_workable",
    boards: [
      { company: "Vertigo Games", provider: "workable", slug: "vertigogames" },
      { company: "Loom Games", provider: "workable", slug: "loomgames" },
      { company: "Hiroba Games", provider: "workable", slug: "hiroba-games" },
      { company: "FERASET", provider: "workable", slug: "feraset" },
      { company: "Complead (Sanction Scanner)", provider: "workable", slug: "complead" },
      { company: "DataSurgery", provider: "workable", slug: "datasurgery-yazilim-ve-danismanlik-1" },
      { company: "Teltonika", provider: "workable", slug: "teltonika" },
      { company: "Azeus Convene", provider: "workable", slug: "azeus-convene" },
      { company: "Kondukto (Invicti Security)", provider: "workable", slug: "invicti-security" },
      { company: "Hyperlab", provider: "workable", slug: "hyperlab" },
    ],
  },
  wave5d: {
    sourceId: "breezy",
    lockName: "collector_wave5d_breezy_recruitee",
    boards: [
      { company: "Pixery", provider: "breezy", slug: "pixery" },
      { company: "Trio Mobil", provider: "recruitee", slug: "triomobil" },
      { company: "SmartMessage", provider: "breezy", slug: "smartmessage" },
      { company: "HotelRunner", provider: "breezy", slug: "hotelrunner" },
      { company: "SOCRadar", provider: "breezy", slug: "socradar" },
      { company: "CyberArrow", provider: "recruitee", slug: "cyberarrow" },
      { company: "Mikro Yazılım", provider: "recruitee", slug: "mikroyazilim" },
      { company: "TikTak", provider: "breezy", slug: "tiktak" },
      { company: "Otelz", provider: "breezy", slug: "otelz" },
      { company: "Zeo Agency", provider: "breezy", slug: "zeo-agency" },
      { company: "Dogma Alares", provider: "breezy", slug: "dogma-alares" },
    ],
  },
  wave5e: {
    sourceId: "smartrecruiters",
    lockName: "collector_wave5e_sr_rss_xml",
    boards: [
      { company: "Brandefense", provider: "smartrecruiters_tr", slug: "brandefense" },
      { company: "Sensgreen", provider: "smartrecruiters_tr", slug: "sensgreen" },
      { company: "OPLOG", provider: "rss", slug: "oplog.teamtailor.com/jobs.rss", url: "https://oplog.teamtailor.com/jobs.rss", careerUrl: "https://careers.oplog.io/" },
      { company: "DFDS Türkiye", provider: "rss", slug: "dfdsturkey.teamtailor.com/jobs.rss", url: "https://dfdsturkey.teamtailor.com/jobs.rss", careerUrl: "https://dfdsturkey.teamtailor.com/" },
      { company: "team.blue", provider: "rss", slug: "teamblue.teamtailor.com/jobs.rss", url: "https://teamblue.teamtailor.com/jobs.rss", careerUrl: "https://teamblue.teamtailor.com/" },
      { company: "Avery Dennison Türkiye", provider: "smartrecruiters_tr", slug: "averydennison" },
      { company: "NAGASE Europa", provider: "personio_xml", slug: "nagase-europa-gmbh.jobs.personio.com/xml", url: "https://nagase-europa-gmbh.jobs.personio.com/xml", careerUrl: "https://nagase-europa-gmbh.jobs.personio.com/" },
      { company: "Red Bull Türkiye", provider: "smartrecruiters_tr", slug: "redbull" },
      { company: "Expeditors Türkiye", provider: "smartrecruiters_tr", slug: "expeditors" },
      { company: "Endeavor Türkiye / Global", provider: "rss", slug: "careers.endeavor.org/jobs.rss", url: "https://careers.endeavor.org/jobs.rss", careerUrl: "https://careers.endeavor.org/" },
    ],
  },
};

const jsonResponse = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function sanitizeLog(value: unknown): string {
  return String(value ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/(apikey|api_key|token|secret|password|authorization)=([^&\s]+)/gi, "$1=[REDACTED]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
    .replace(/\+?\d[\d\s-]{8,}\d/g, "[REDACTED_PHONE]")
    .slice(0, 300);
}

async function sha256Hex(value: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  if (!a || !b || a.length < 32 || a.length > 256 || b.length < 32 || b.length > 256) return false;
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
  if (/\b(accounting|accountant|muhasebe\w*|audit\w*|denetim\w*|fp&a|treasury|hazine|tax|vergi|payroll|bordro|talent acquisition|legal|hukuk|videographer|web design|design internship|software engineer\w*|backend|frontend|devops|qa engineer\w*|full.?stack|android developer|ios developer|mobile developer|game developer|unity developer|software developer)\b|\/\s*design\b/.test(t)) {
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

function safeHttpsUrl(value: unknown): string | null {
  try {
    const u = new URL(String(value || ""));
    if (u.protocol !== "https:" || u.username || u.password) return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

function endpoint(board: Board, offset = 0): string {
  switch (board.provider) {
    case "ashby": return `https://api.ashbyhq.com/posting-api/job-board/${board.slug}`;
    case "greenhouse": return `https://boards-api.greenhouse.io/v1/boards/${board.slug}/jobs`;
    case "lever": return `https://api.lever.co/v0/postings/${board.slug}?mode=json&limit=50&skip=${offset}`;
    case "smartrecruiters": return `https://api.smartrecruiters.com/v1/companies/${board.slug}/postings?limit=100&offset=${offset}`;
    case "smartrecruiters_tr": return `https://api.smartrecruiters.com/v1/companies/${board.slug}/postings?country=tr&limit=100&offset=${offset}`;
    case "recruitee": return `https://${board.slug}.recruitee.com/api/offers/`;
    case "workable": return `https://apply.workable.com/api/v1/widget/accounts/${board.slug}`;
    case "breezy": return `https://${board.slug}.breezy.hr/json`;
    case "rss":
    case "personio_xml": {
      const safe = safeHttpsUrl(board.url);
      if (!safe) throw new Error("unsafe_feed_url");
      return safe;
    }
    default: throw new Error("unsupported_provider");
  }
}

function decodeXml(str: string): string {
  return String(str || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, " ").trim();
}

function xmlTag(block: string, tag: string): string {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return m ? decodeXml(m[1]) : "";
}

function parseXmlFeed(board: Board, xmlText: string): NormJob[] {
  if (!xmlText.trim().startsWith("<")) throw new Error("bad_xml");
  if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(xmlText)) throw new Error("unsafe_xml_dtd");
  if (xmlText.length > 4_000_000) throw new Error("xml_too_large");
  const out: NormJob[] = [];
  const seen = new Set<string>();
  if (board.provider === "personio_xml") {
    const baseCareer = (safeHttpsUrl(board.careerUrl || "") || "").replace(/\/+$/, "");
    for (const block of (xmlText.match(/<position\b[\s\S]*?<\/position>/gi) || [])) {
      const id = xmlTag(block, "id");
      const title = xmlTag(block, "name");
      const link = safeHttpsUrl(`${baseCareer}/job/${encodeURIComponent(id)}`);
      if (!id || !title || !link || seen.has(link)) continue;
      seen.add(link);
      out.push({
        provider: "personio_xml",
        board_key: `personio_xml/${board.slug}`,
        provider_job_id: id,
        company: board.company,
        title,
        location: xmlTag(block, "office"),
        department: xmlTag(block, "department") || xmlTag(block, "schedule"),
        source_url: link,
        revision: xmlTag(block, "createdAt"),
        identity_key: `ats:${link}`,
      });
    }
    return out;
  }
  for (const block of (xmlText.match(/<item\b[\s\S]*?<\/item>/gi) || [])) {
    const title = xmlTag(block, "title");
    const link = safeHttpsUrl(xmlTag(block, "link") || xmlTag(block, "guid"));
    if (!title || !link || seen.has(link)) continue;
    seen.add(link);
    const locTag = xmlTag(block, "tt:location") || xmlTag(block, "location");
    const remoteTag = xmlTag(block, "tt:remoteStatus");
    const desc = xmlTag(block, "description").slice(0, 200);
    const location = ([locTag, /fully|hybrid/i.test(remoteTag) ? remoteTag : ""].filter(Boolean).join(" ") || desc).slice(0, 140);
    out.push({
      provider: "rss",
      board_key: `rss/${board.slug}`,
      provider_job_id: link.split("/").pop() || link.slice(-24),
      company: board.company,
      title,
      location,
      department: xmlTag(block, "tt:department") || xmlTag(block, "category"),
      source_url: link,
      revision: xmlTag(block, "pubDate"),
      identity_key: `ats:${link}`,
    });
  }
  return out;
}

function extractLocation(provider: string, raw: Record<string, unknown>): string {
  const base = provider === "smartrecruiters_tr" ? "smartrecruiters" : provider;
  let loc = (raw.location ?? (raw.categories as Record<string, unknown> | undefined)?.location ?? "") as unknown;
  if (loc && typeof loc === "object") {
    const obj = loc as Record<string, unknown>;
    const name = obj.name || ["city", "region", "country"].map((k) => {
      const v = obj[k];
      return v && typeof v === "object" ? (v as Record<string, unknown>).name : v;
    }).filter(Boolean).join(", ");
    return obj.is_remote && !/remote/i.test(String(name)) ? `${name} (Remote)`.trim() : String(name || "");
  }
  if (base === "recruitee" || base === "workable") {
    const parts = [raw.city, raw.country, loc].map((v) => String(v || "").trim()).filter(Boolean);
    const uniq: string[] = [];
    for (const p of parts) if (!uniq.some((u) => u.toLowerCase() === p.toLowerCase())) uniq.push(p);
    if ((raw.remote || raw.telecommuting) && !uniq.some((p) => /remote/i.test(p))) uniq.push("Remote");
    return uniq.join(", ");
  }
  if (base === "ashby" && raw.isRemote && !/remote/i.test(String(loc))) {
    return `${loc ? `${loc}, ` : ""}Remote`;
  }
  if (base === "lever") {
    const baseLoc = String(loc || "").trim();
    const wp = String(raw.workplaceType || "").trim().toLowerCase();
    if ((wp === "remote" || wp === "hybrid") && !new RegExp(wp, "i").test(baseLoc)) {
      const label = wp === "remote" ? "Remote" : "Hybrid";
      return `${baseLoc ? `${baseLoc} ` : ""}(${label})`.trim();
    }
    return baseLoc;
  }
  return String(loc || "").trim();
}

type NormJob = {
  provider: string;
  board_key: string;
  provider_job_id: string;
  company: string;
  title: string;
  location: string;
  department: string;
  source_url: string;
  revision: string;
  identity_key: string;
};

function normalizeRaw(board: Board, raw: Record<string, unknown>): NormJob | null {
  const base = board.provider === "smartrecruiters_tr" ? "smartrecruiters" : board.provider;
  if (board.provider === "ashby" && raw.isListed === false) return null;
  let srcUrl = raw.absolute_url || raw.hostedUrl || raw.jobUrl || raw.careers_url || raw.url;
  if (base === "smartrecruiters" && raw.id) srcUrl = `https://jobs.smartrecruiters.com/${board.slug}/${raw.id}`;
  const cleanUrl = safeHttpsUrl(srcUrl);
  if (!cleanUrl) return null;
  const id = String(raw.id || raw.shortcode || new URL(cleanUrl).pathname.replace(/\/+$/, "").split("/").pop() || "");
  const title = String(raw.title || raw.text || raw.name || "").replace(/\s+/g, " ").trim();
  if (!id || !title) return null;
  const location = extractLocation(board.provider, raw);
  const cats = raw.categories as Record<string, unknown> | undefined;
  const deptObj = raw.department as Record<string, unknown> | undefined;
  const depts = Array.isArray(raw.departments)
    ? raw.departments.map((d) => (d && typeof d === "object" ? (d as Record<string, unknown>).name : d)).filter(Boolean).join(", ")
    : "";
  const department = String(deptObj?.label || raw.department || raw.team || cats?.department || cats?.team || depts || "").trim();
  const revision = String(raw.updated_at || raw.updatedAt || raw.releasedDate || raw.publishedAt || raw.published_on || raw.published_date || "");
  return {
    provider: board.provider,
    board_key: `${board.provider}/${board.slug}`,
    provider_job_id: id,
    company: board.company,
    title,
    location,
    department,
    source_url: cleanUrl,
    revision,
    identity_key: `ats:${cleanUrl}`,
  };
}

async function fetchBoard(board: Board): Promise<NormJob[]> {
  const base = board.provider === "smartrecruiters_tr" ? "smartrecruiters" : board.provider;
  const seen = new Map<string, NormJob>();
  const pageSize = board.provider === "lever" ? 50 : 100;
  const maxPages = board.provider === "lever" ? 6 : (["smartrecruiters", "smartrecruiters_tr"].includes(board.provider) ? 5 : 1);

  const perBoardTimeoutMs = board.provider === "lever" ? 18000 : 10000;
  for (let page = 0; page < maxPages; page++) {
    const offset = page * pageSize;
    const url = endpoint(board, offset);
    let res: Response | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        res = await fetch(url, {
          headers: { Accept: "application/json, application/xml, text/xml, */*", "User-Agent": "JobHunterWaveCollector/2.2" },
          redirect: "manual",
          signal: AbortSignal.timeout(perBoardTimeoutMs),
        });
      } catch (err) {
        const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        if (isTimeout && attempt === 1) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        throw err;
      }
      if (res.status === 429 || (res.status >= 500 && res.status < 600)) {
        if (attempt === 1) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
      }
      break;
    }
    if (!res || res.status < 200 || res.status >= 300) throw new Error(`http_${res?.status ?? 0}`);
    if (board.provider === "rss" || board.provider === "personio_xml") {
      const xmlText = await res.text();
      for (const item of parseXmlFeed(board, xmlText)) {
        if (!seen.has(item.identity_key)) seen.set(item.identity_key, item);
      }
      break;
    }
    const data = await res.json();
    let rawList: unknown;
    let total: number | null = null;
    if (base === "lever" || base === "breezy") {
      rawList = data;
    } else {
      const keyMap: Record<string, string> = { greenhouse: "jobs", smartrecruiters: "content", ashby: "jobs", recruitee: "offers", workable: "jobs" };
      rawList = (data as Record<string, unknown>)?.[keyMap[base]];
      total = base === "smartrecruiters" ? Number((data as Record<string, unknown>)?.totalFound ?? NaN) : null;
      if (Number.isNaN(total)) total = null;
    }
    if (!Array.isArray(rawList)) throw new Error("bad_schema");
    for (const raw of rawList) {
      if (!raw || typeof raw !== "object") continue;
      const item = normalizeRaw(board, raw as Record<string, unknown>);
      if (item && !seen.has(item.identity_key)) seen.set(item.identity_key, item);
    }
    if (maxPages === 1) break;
    if (total !== null && offset + rawList.length >= total) break;
    if (rawList.length < pageSize) break;
  }
  return [...seen.values()];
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
  if (!res.ok) throw new Error(`db_http_${res.status}`);
  const txt = await res.text();
  return txt ? JSON.parse(txt) : null;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405);

  let body: { wave?: string; run?: number; mode?: string };
  try {
    const raw = await req.text();
    if (raw.length > 300) return jsonResponse({ error: "invalid_body" }, 400);
    body = JSON.parse(raw);
  } catch {
    return jsonResponse({ error: "invalid_body" }, 400);
  }

  const waveKey = String(body.wave || "");
  const wave = WAVES[waveKey];
  const mode = body.mode === "cron" ? "cron" : "manual";
  const slot = Number(body.run ?? 0);
  if (!wave) return jsonResponse({ error: "invalid_wave" }, 400);
  if (mode === "manual" && slot !== 1 && slot !== 2) return jsonResponse({ error: "invalid_run_slot" }, 400);

  // 1) Vault-backed S2S secret verification (rejects manual nonce headers in cron mode)
  if (mode === "cron" && req.headers.get("x-wave1-token")) {
    return jsonResponse({ error: "manual_nonce_disallowed_for_cron" }, 401);
  }
  const headerSecret = req.headers.get("x-cron-secret") || "";
  const vaultSecret = (await db("rpc/radar_get_cron_secret", { p_secret_name: "job_hunter_cron_s2s_secret" })) as string | null;
  if (!vaultSecret || !(await constantTimeEqual(headerSecret, vaultSecret))) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  // 2) Circuit breaker check (cron mode fails closed if cron_enabled=false; manual still enforces paid=0 & DB<80%)
  const cb = (await db("rpc/radar_check_circuit_breaker", {
    p_edge_invocations_30d: 0,
    p_mode: mode,
  })) as { allow_run: boolean; trip_reasons: string[]; db_bytes: number; paid_sources_enabled: number; cron_enabled: boolean };
  if (!cb?.allow_run) {
    return jsonResponse({ error: "circuit_breaker_tripped", circuit_breaker: cb }, 503);
  }

  // 3) Advisory lock & concurrency guard
  const lock = (await db("rpc/radar_acquire_collector_lock", {
    p_lock_name: wave.lockName,
    p_stale_minutes: 15,
  })) as { acquired: boolean; reason?: string };
  if (!lock?.acquired) {
    return jsonResponse({ error: "lock_not_acquired", lock }, 409);
  }

  try {
    const today = new Date().toISOString().slice(0, 10);
    const runKey = mode === "manual" ? `ats-${waveKey}-prod-v3:${slot}` : `ats-${waveKey}-cron:${today}`;
    const existingRun = (await db(
      `radar_collection_runs?select=id,state,returned_count,accepted_count,metrics&idempotency_key=eq.${encodeURIComponent(runKey)}`,
    )) as Array<Record<string, unknown>>;
    if (existingRun.length) return jsonResponse({ replay: true, run: existingRun[0] });

    const now = new Date().toISOString();
    const [run] = (await db("radar_collection_runs?select=id", {
      source_id: wave.sourceId,
      idempotency_key: runKey,
      scheduled_for: now,
      started_at: now,
      state: "running",
      reserved_cost_usd: 0,
    })) as Array<{ id: string }>;

    try {
      const existingJobs = (await db("radar_jobs?select=id,identity_key,source_claims,is_closed")) as Array<{
        id: string; identity_key: string; source_claims: Record<string, unknown> | null; is_closed: boolean;
      }>;
      const byIdentity = new Map(existingJobs.map((j) => [j.identity_key, j]));
      const decisions = (await db("radar_user_decisions?select=job_id,status")) as Array<{ job_id: string; status: string }>;
      const suppressedIds = new Set(decisions.filter((d) => ["applied", "dismissed", "rejected", "offer"].includes(d.status)).map((d) => d.job_id));

      const boardStats: Array<Record<string, unknown>> = [];
      const itemsToIngest: Array<Record<string, unknown>> = [];
      const seenEligibleKeys = new Set<string>();
      let rawTotal = 0;
      let eligibleTotal = 0;
      let newCount = 0;
      let updatedCount = 0;
      let unchangedSkipped = 0;
      let suppressedCount = 0;
      let manualGradCount = 0;
      let okBoards = 0;

      for (const board of wave.boards) {
        try {
          const jobs = await fetchBoard(board);
          okBoards++;
          rawTotal += jobs.length;
          let boardEligible = 0;
          for (const j of jobs) {
            if (!isEligibleLocation(j.location) || !isFreshRevision(j.revision) || !isEligibleRole(j.title, j.department)) continue;
            boardEligible++;
            eligibleTotal++;
            seenEligibleKeys.add(j.identity_key);
            const grad = assessGraduation(`${j.title} ${j.department}`);
            if (grad.manual_review_required) manualGradCount++;

            const waveHash = await sha256Hex(JSON.stringify({
              title: j.title, company: j.company, location: j.location,
              source_url: j.source_url, department: j.department,
            }));

            const prev = byIdentity.get(j.identity_key);
            if (prev && suppressedIds.has(prev.id)) {
              suppressedCount++;
              continue;
            }
            const prevHash = typeof prev?.source_claims?.wave_hash === "string"
              ? prev.source_claims.wave_hash
              : (typeof prev?.source_claims?.wave1_hash === "string" ? prev.source_claims.wave1_hash : "");

            if (prev && prevHash === waveHash) {
              unchangedSkipped++;
              await db(`radar_jobs?id=eq.${prev.id}`, { last_seen_at: now, is_closed: false }, "PATCH");
              continue;
            }
            if (prev) updatedCount++; else newCount++;

            itemsToIngest.push({
              provider_job_id: j.provider_job_id,
              raw: { provider: j.provider, board_key: j.board_key, id: j.provider_job_id, title: j.title, location: j.location, url: j.source_url },
              job: {
                identity_key: j.identity_key,
                title: j.title,
                company: j.company,
                location: j.location,
                work_type: /remote|uzaktan/i.test(j.location) ? "remote" : "onsite",
                source_url: j.source_url,
                apply_url: j.source_url,
                description: `${j.company} — ${j.title} (${j.location})`,
                country_restrictions: null,
                source_claims: {
                  wave: waveKey,
                  board_key: j.board_key,
                  provider: j.provider,
                  wave_hash: waveHash,
                  wave1_hash: waveHash,
                  graduation_status: grad.status,
                  manual_review_required: grad.manual_review_required,
                },
                published_at: /^\d{4}-\d{2}-\d{2}/.test(j.revision) ? j.revision : null,
                expires_at: null,
                is_closed: false,
                closure_evidence: null,
              },
            });
          }
          boardStats.push({ company: board.company, board_key: `${board.provider}/${board.slug}`, ok: true, raw: jobs.length, eligible: boardEligible });
        } catch (err) {
          boardStats.push({ company: board.company, board_key: `${board.provider}/${board.slug}`, ok: false, error: sanitizeLog((err as Error)?.message) });
        }
      }

      // Check for closed jobs belonging to this wave (only if all boards succeeded)
      let closedCount = 0;
      if (okBoards === wave.boards.length) {
        for (const prev of existingJobs) {
          if (prev.source_claims?.wave === waveKey && !prev.is_closed && !seenEligibleKeys.has(prev.identity_key)) {
            closedCount++;
            await db(`radar_jobs?id=eq.${prev.id}`, { is_closed: true, closure_evidence: `missing_in_${runKey}` }, "PATCH");
          }
        }
      }

      const state = okBoards === wave.boards.length ? "succeeded" : (okBoards > 0 ? "partial" : "failed");
      const metrics = {
        wave: waveKey,
        mode,
        boards_ok: okBoards,
        boards_failed: wave.boards.length - okBoards,
        raw_total: rawTotal,
        eligible_total: eligibleTotal,
        new_count: newCount,
        updated_count: updatedCount,
        closed_count: closedCount,
        unchanged_skipped_observations: unchangedSkipped,
        suppressed_applied: suppressedCount,
        manual_graduation_queue: manualGradCount,
        paid_calls: 0,
        actual_cost_usd: 0,
        boards: boardStats,
      };

      if (state === "failed") {
        await db(`radar_collection_runs?id=eq.${run.id}`, { state: "failed", completed_at: new Date().toISOString(), error_code: "all_boards_failed", metrics }, "PATCH");
        return jsonResponse({ error: "all_boards_failed", metrics }, 502);
      }

      const receipt = await db("rpc/radar_ingest_run", {
        p_run_id: run.id,
        p_items: itemsToIngest,
        p_returned: rawTotal,
        p_state: state,
        p_cost: 0,
        p_metrics: metrics,
      });

      return jsonResponse({ ok: true, wave: waveKey, mode, run_key: runKey, state, receipt, metrics, circuit_breaker: cb });
    } catch (err) {
      await db(`radar_collection_runs?id=eq.${run.id}`, { state: "failed", completed_at: new Date().toISOString(), error_code: sanitizeLog((err as Error)?.message) }, "PATCH").catch(() => {});
      return jsonResponse({ error: "collector_failed", detail: sanitizeLog((err as Error)?.message) }, 500);
    }
  } finally {
    await db("rpc/radar_release_collector_lock", { p_lock_name: wave.lockName }).catch(() => {});
  }
});

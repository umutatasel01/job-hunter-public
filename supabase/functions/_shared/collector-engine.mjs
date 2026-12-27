// Pure runtime-agnostic (Deno + Node 24) hardened collector core for ats-wave-collector.
// Enforces:
// - Greenhouse meta.total completeness guard (42 reported / 0 returned -> INCOMPLETE_FEED, 0 closures)
// - Lever (up to 1,000+ via chunked pagination + PAGE_BUDGET fail-closed) & SmartRecruiters totalFound completeness guard
// - Strict HTTP 429 Retry-After compliance (delta seconds + HTTP-date; never retries earlier than Retry-After)
// - Tracking-parameter-free canonical identity (provider + board + provider_job_id) with legacy URL alias preservation
// - Paginated PostgREST reads (>1,000 rows without silent truncation)
// - Controlled retry of failed/partial daily runs (only succeeded runs replay-short-circuit)
// - Atomic wave persistence (zero pre-ingest closures; DB write failures never report succeeded and never close jobs)
// - Europe/Istanbul (UTC+3) daily keys & deadline boundaries + reopened listing tracking.

import { ALL_81_WAVES } from './ats-waves-config.mjs';
import {
  istanbulDateString,
  isDeadlineExpiredIstanbul,
  parseRetryAfterSec,
} from './time-retry.mjs';
import {
  extractAtsIdentityFromUrl,
  identityKey,
  legacyUrlIdentityKey,
  safeUrl,
} from './normalize.mjs';

export const WAVES = ALL_81_WAVES;
export const MAX_DAILY_RETRIES = 2;
export const DEFAULT_MAX_INLINE_RETRY_WAIT_MS = 5_000;

export function deriveCanonicalKeyForExistingRow(row) {
  const explicit = row?.source_claims?.canonical_identity_key;
  if (typeof explicit === 'string' && explicit) return explicit;
  const rawKey = String(row?.identity_key || '').trim();
  if (!rawKey) return null;
  if (/^ats:(ashby|greenhouse|lever|smartrecruiters|recruitee|workable|breezy|rss|personio_xml):[^:]+:[^:]+$/.test(rawKey)) {
    return rawKey;
  }
  const candidateUrl = rawKey.startsWith('ats:http') ? rawKey.slice(4) : (rawKey.startsWith('url:http') ? rawKey.slice(4) : row?.source_url || '');
  const extracted = extractAtsIdentityFromUrl(candidateUrl);
  if (extracted) {
    return `ats:${extracted.provider}:${extracted.board}:${extracted.jobId}`;
  }
  const cleanLegacy = legacyUrlIdentityKey(candidateUrl);
  return cleanLegacy || rawKey;
}

export function sanitizeLog(value) {
  return String(value ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/(apikey|api_key|token|secret|password|authorization)=([^&\s]+)/gi, '$1=[REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/\+?\d[\d\s-]{8,}\d/g, '[REDACTED_PHONE]')
    .slice(0, 300);
}

export async function sha256Hex(value) {
  const buf = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value ?? '')));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function constantTimeEqual(a, b) {
  if (!a || !b || a.length < 32 || a.length > 256 || b.length < 32 || b.length > 256) return false;
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

export function normText(value) {
  return String(value ?? '').normalize('NFKD').replace(/ı/g, 'i').replace(/İ/g, 'i')
    .replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

export function isEligibleLocation(location) {
  const loc = normText(location).replace(/[^a-z0-9]/g, '');
  if (loc.includes('istanbul')) return true;
  const isRemote = loc.includes('remote') || loc.includes('uzaktan');
  const allowsTr = ['turkey', 'turkiye', 'worldwide', 'anywhereintheworld', 'dunyageneli'].some((t) => loc.includes(t));
  return isRemote && allowsTr;
}

export function isFreshRevision(revision) {
  const m = String(revision || '').trim().match(/^(\d{4})-/);
  return !m || Number(m[1]) >= 2025;
}

export function isEligibleRole(title, department) {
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

export function safeHttpsUrl(value) {
  const cleaned = safeUrl(String(value || ''));
  if (!cleaned || !cleaned.startsWith('https://')) return null;
  return cleaned;
}

export function boardEndpoint(board, offset = 0) {
  switch (board.provider) {
    case 'ashby': return `https://api.ashbyhq.com/posting-api/job-board/${board.slug}`;
    case 'greenhouse': return `https://boards-api.greenhouse.io/v1/boards/${board.slug}/jobs?content=true`;
    case 'lever': return `https://api.lever.co/v0/postings/${board.slug}?mode=json&limit=50&skip=${offset}`;
    case 'smartrecruiters': return `https://api.smartrecruiters.com/v1/companies/${board.slug}/postings?limit=100&offset=${offset}`;
    case 'smartrecruiters_tr': return `https://api.smartrecruiters.com/v1/companies/${board.slug}/postings?country=tr&limit=100&offset=${offset}`;
    case 'recruitee': return `https://${board.slug}.recruitee.com/api/offers/`;
    case 'workable': return `https://apply.workable.com/api/v1/widget/accounts/${board.slug}`;
    case 'breezy': return `https://${board.slug}.breezy.hr/json`;
    case 'rss':
    case 'personio_xml': {
      const safe = safeHttpsUrl(board.url);
      if (!safe) throw new Error('unsafe_feed_url');
      return safe;
    }
    default: throw new Error('unsupported_provider');
  }
}

function decodeXml(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ').trim();
}

function xmlTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? decodeXml(m[1]) : '';
}

export function parseXmlFeed(board, xmlText) {
  if (!xmlText.trim().startsWith('<')) throw new Error('bad_xml');
  if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(xmlText)) throw new Error('unsafe_xml_dtd');
  if (xmlText.length > 4_000_000) throw new Error('xml_too_large');
  const out = [];
  const seen = new Set();
  if (board.provider === 'personio_xml') {
    const baseCareer = (safeHttpsUrl(board.careerUrl || '') || '').replace(/\/+$/, '');
    for (const block of (xmlText.match(/<position\b[\s\S]*?<\/position>/gi) || [])) {
      const id = xmlTag(block, 'id');
      const title = xmlTag(block, 'name');
      const link = safeHttpsUrl(`${baseCareer}/job/${encodeURIComponent(id)}`);
      if (!id || !title || !link) continue;
      const key = identityKey({ source: 'personio_xml', sourceId: id, company: board.company, boardSlug: board.slug, url: link, applyUrl: link });
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        provider: 'personio_xml',
        board_key: `personio_xml/${board.slug}`,
        provider_job_id: id,
        company: board.company,
        title,
        location: xmlTag(block, 'office'),
        department: xmlTag(block, 'department') || xmlTag(block, 'schedule'),
        description: xmlTag(block, 'jobDescriptions').slice(0, 6000),
        source_url: link,
        deadline: '',
        revision: xmlTag(block, 'createdAt'),
        identity_key: key,
        legacy_identity_key: legacyUrlIdentityKey(link),
      });
    }
    return out;
  }
  for (const block of (xmlText.match(/<item\b[\s\S]*?<\/item>/gi) || [])) {
    const title = xmlTag(block, 'title');
    const link = safeHttpsUrl(xmlTag(block, 'link') || xmlTag(block, 'guid'));
    if (!title || !link) continue;
    const jobId = new URL(link).pathname.replace(/\/+$/, '').split('/').pop() || link.slice(-24);
    const key = identityKey({ source: 'rss', sourceId: jobId, company: board.company, boardSlug: board.slug, url: link, applyUrl: link });
    if (seen.has(key)) continue;
    seen.add(key);
    const locTag = xmlTag(block, 'tt:location') || xmlTag(block, 'location');
    const remoteTag = xmlTag(block, 'tt:remoteStatus');
    const desc = xmlTag(block, 'description');
    const location = ([locTag, /fully|hybrid/i.test(remoteTag) ? remoteTag : ''].filter(Boolean).join(' ') || desc.slice(0, 200)).slice(0, 140);
    out.push({
      provider: 'rss',
      board_key: `rss/${board.slug}`,
      provider_job_id: jobId,
      company: board.company,
      title,
      location,
      department: xmlTag(block, 'tt:department') || xmlTag(block, 'category'),
      description: desc.slice(0, 6000),
      source_url: link,
      deadline: '',
      revision: xmlTag(block, 'pubDate'),
      identity_key: key,
      legacy_identity_key: legacyUrlIdentityKey(link),
    });
  }
  return out;
}

export function extractLocation(provider, raw) {
  const base = provider === 'smartrecruiters_tr' ? 'smartrecruiters' : provider;
  const loc = raw.location ?? raw.categories?.location ?? '';
  if (loc && typeof loc === 'object') {
    const name = loc.name || ['city', 'region', 'country'].map((k) => {
      const v = loc[k];
      return v && typeof v === 'object' ? v.name : v;
    }).filter(Boolean).join(', ');
    return loc.is_remote && !/remote/i.test(String(name)) ? `${name} (Remote)`.trim() : String(name || '');
  }
  if (base === 'recruitee' || base === 'workable') {
    const parts = [raw.city, raw.country, loc].map((v) => String(v || '').trim()).filter(Boolean);
    const uniq = [];
    for (const p of parts) if (!uniq.some((u) => u.toLowerCase() === p.toLowerCase())) uniq.push(p);
    if ((raw.remote || raw.telecommuting) && !uniq.some((p) => /remote/i.test(p))) uniq.push('Remote');
    return uniq.join(', ');
  }
  if (base === 'ashby' && raw.isRemote && !/remote/i.test(String(loc))) {
    return `${loc ? `${loc}, ` : ''}Remote`;
  }
  if (base === 'lever') {
    const baseLoc = String(loc || '').trim();
    const wp = String(raw.workplaceType || '').trim().toLowerCase();
    if ((wp === 'remote' || wp === 'hybrid') && !new RegExp(wp, 'i').test(baseLoc)) {
      const label = wp === 'remote' ? 'Remote' : 'Hybrid';
      return `${baseLoc ? `${baseLoc} ` : ''}(${label})`.trim();
    }
    return baseLoc;
  }
  return String(loc || '').trim();
}

export function normalizeRaw(board, raw) {
  const base = board.provider === 'smartrecruiters_tr' ? 'smartrecruiters' : board.provider;
  if (board.provider === 'ashby' && raw.isListed === false) return null;
  let srcUrl = raw.absolute_url || raw.hostedUrl || raw.jobUrl || raw.careers_url || raw.url;
  if (base === 'smartrecruiters' && raw.id) srcUrl = `https://jobs.smartrecruiters.com/${board.slug}/${raw.id}`;
  const cleanUrl = safeHttpsUrl(srcUrl);
  if (!cleanUrl) return null;
  const id = String(raw.id || raw.shortcode || new URL(cleanUrl).pathname.replace(/\/+$/, '').split('/').pop() || '');
  const title = String(raw.title || raw.text || raw.name || '').replace(/\s+/g, ' ').trim();
  if (!id || !title) return null;
  const location = extractLocation(board.provider, raw);
  const depts = Array.isArray(raw.departments)
    ? raw.departments.map((d) => (d && typeof d === 'object' ? d.name : d)).filter(Boolean).join(', ')
    : '';
  const department = String(raw.department?.label || raw.department || raw.team || raw.categories?.department || raw.categories?.team || depts || '').trim();
  const revision = String(raw.updated_at || raw.updatedAt || raw.releasedDate || raw.publishedAt || raw.published_on || raw.published_date || '');
  const rawDeadline = String(raw.applicationDeadline || raw.closingDate || raw.close_at || '');
  const deadline = /^\d{4}-\d{2}-\d{2}/.test(rawDeadline) ? rawDeadline.slice(0, 10) : '';
  const desc = String(raw.content || raw.descriptionPlain || raw.description || '').slice(0, 10000);
  return {
    provider: board.provider,
    board_key: `${board.provider}/${board.slug}`,
    provider_job_id: id,
    company: board.company,
    title,
    location,
    department,
    description: desc,
    source_url: cleanUrl,
    deadline,
    revision,
    identity_key: identityKey({ source: board.provider, sourceId: id, company: board.company, boardSlug: board.slug, url: cleanUrl, applyUrl: cleanUrl }),
    legacy_identity_key: legacyUrlIdentityKey(cleanUrl),
  };
}

export async function fetchBoard(board, options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
    nowMs = Date.now(),
    maxInlineRetryWaitMs = DEFAULT_MAX_INLINE_RETRY_WAIT_MS,
    maxPages: customMaxPages = undefined,
  } = options;
  const base = board.provider === 'smartrecruiters_tr' ? 'smartrecruiters' : board.provider;
  const seen = new Map();
  const pageSize = board.provider === 'lever' ? 50 : 100;
  const maxPages = customMaxPages ?? (board.provider === 'lever' ? 20 : (['smartrecruiters', 'smartrecruiters_tr'].includes(board.provider) ? 10 : 1));
  const perBoardTimeoutMs = board.provider === 'lever' ? 18000 : 10000;
  let fetchedRawCount = 0;

  for (let page = 0; page < maxPages; page++) {
    const offset = page * pageSize;
    const url = boardEndpoint(board, offset);
    let res = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        res = await fetchImpl(url, {
          headers: { Accept: 'application/json, application/xml, text/xml, */*', 'User-Agent': 'JobHunterWaveCollector/2.3' },
          redirect: 'manual',
          signal: AbortSignal.timeout(perBoardTimeoutMs),
        });
      } catch (err) {
        const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
        if (isTimeout && attempt === 1) {
          await sleepImpl(800);
          continue;
        }
        throw err;
      }

      if (res.status === 429) {
        const retryAfterSec = parseRetryAfterSec(res.headers?.get?.('retry-after'), nowMs, 3600);
        const waitMs = retryAfterSec * 1000;
        if (attempt === 1 && waitMs <= maxInlineRetryWaitMs) {
          await sleepImpl(waitMs);
          continue;
        }
        const err = new Error(`rate_limited_429_retry_after_${retryAfterSec}s`);
        err.code = 'RATE_LIMITED';
        err.status = 429;
        err.retryAfterSec = retryAfterSec;
        throw err;
      }
      if (res.status >= 500 && res.status < 600) {
        if (attempt === 1) {
          await sleepImpl(800);
          continue;
        }
      }
      break;
    }

    if (!res || res.status < 200 || res.status >= 300) {
      const err = new Error(`http_${res?.status ?? 0}`);
      err.code = 'HTTP_ERROR';
      err.status = res?.status ?? 0;
      throw err;
    }

    if (board.provider === 'rss' || board.provider === 'personio_xml') {
      const xmlText = await res.text();
      for (const item of parseXmlFeed(board, xmlText)) {
        if (!seen.has(item.identity_key)) seen.set(item.identity_key, item);
      }
      return [...seen.values()];
    }

    const data = await res.json();
    let rawList;
    let total = null;
    if (base === 'lever' || base === 'breezy') {
      rawList = data;
    } else {
      const keyMap = { greenhouse: 'jobs', smartrecruiters: 'content', ashby: 'jobs', recruitee: 'offers', workable: 'jobs' };
      rawList = data?.[keyMap[base]];
      const rawTotal = base === 'smartrecruiters' ? data?.totalFound : (base === 'greenhouse' ? data?.meta?.total : null);
      if (rawTotal !== null && rawTotal !== undefined && rawTotal !== '' && !Number.isNaN(Number(rawTotal))) {
        total = Number(rawTotal);
      }
    }
    if (!Array.isArray(rawList)) {
      const err = new Error('bad_schema');
      err.code = 'BAD_SCHEMA';
      throw err;
    }
    fetchedRawCount += rawList.length;

    for (const raw of rawList) {
      if (!raw || typeof raw !== 'object') continue;
      const item = normalizeRaw(board, raw);
      if (!item) continue;
      if (seen.has(item.identity_key)) {
        const err = new Error('duplicate_id_or_repeated_page');
        err.code = 'DUPLICATE_ID';
        throw err;
      }
      seen.set(item.identity_key, item);
    }

    if (maxPages === 1) {
      if (base === 'greenhouse' && total !== null && total !== rawList.length) {
        const err = new Error(`incomplete_greenhouse_feed:expected_${total}_got_${rawList.length}`);
        err.code = 'INCOMPLETE_FEED';
        throw err;
      }
      return [...seen.values()];
    }

    if (total !== null && fetchedRawCount >= total) {
      return [...seen.values()];
    }
    if (rawList.length < pageSize) {
      if (total !== null && fetchedRawCount < total) {
        const err = new Error(`incomplete_paginated_feed:expected_${total}_got_${fetchedRawCount}`);
        err.code = 'INCOMPLETE_FEED';
        throw err;
      }
      return [...seen.values()];
    }
  }

  const err = new Error(`page_budget_exceeded:max_${maxPages}_pages`);
  err.code = 'PAGE_BUDGET';
  throw err;
}

export async function dbSelectAll(dbFn, basePath, pageSize = 1000) {
  const all = [];
  const sep = basePath.includes('?') ? '&' : '?';
  for (let offset = 0; ; offset += pageSize) {
    const page = await dbFn(`${basePath}${sep}limit=${pageSize}&offset=${offset}`);
    if (!Array.isArray(page)) {
      throw new Error('db_select_invalid_response');
    }
    all.push(...page);
    if (page.length < pageSize) break;
  }
  return all;
}

export async function resolveRunIdempotencyKey(dbFn, waveKey, mode, slot, nowDate = new Date()) {
  const todayTr = istanbulDateString(nowDate);
  const baseKey = mode === 'manual' ? `ats-${waveKey}-prod-v3:${slot}` : `ats-${waveKey}-cron:${todayTr}`;
  // Keep wildcard '*' literal for PostgREST like filter syntax (do NOT percent-encode '*' to %2A)
  const priorRuns = await dbFn(
    `radar_collection_runs?select=id,idempotency_key,state,started_at,returned_count,accepted_count,metrics&idempotency_key=like.${encodeURIComponent(baseKey)}*&order=started_at.desc`,
  );
  const runs = Array.isArray(priorRuns) ? priorRuns : [];
  const succeeded = runs.find((r) => r.state === 'succeeded');
  if (succeeded) {
    return { replay: true, run: succeeded, runKey: succeeded.idempotency_key || baseKey, attemptNumber: runs.length };
  }
  const activeRunning = runs.find((r) => {
    if (r.state !== 'running' && r.state !== 'starting') return false;
    const startedMs = Date.parse(String(r.started_at || ''));
    return !Number.isNaN(startedMs) && (nowDate.getTime() - startedMs) < 15 * 60_000;
  });
  if (activeRunning) {
    return { inProgress: true, run: activeRunning, runKey: activeRunning.idempotency_key || baseKey, attemptNumber: runs.length };
  }
  if (runs.length === 0) {
    return { replay: false, runKey: baseKey, attemptNumber: 1 };
  }
  if (runs.length >= MAX_DAILY_RETRIES + 1) {
    return { retryLimitExceeded: true, run: runs[0], runKey: baseKey, attemptNumber: runs.length };
  }
  return { replay: false, runKey: `${baseKey}:retry-${runs.length}`, attemptNumber: runs.length + 1 };
}

export async function executeWaveCollection({
  waveKey,
  wave,
  mode,
  slot,
  dbFn,
  evaluateEligibilityFn,
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  nowDate = new Date(),
  maxInlineRetryWaitMs = DEFAULT_MAX_INLINE_RETRY_WAIT_MS,
  maxPages = undefined,
}) {
  const idem = await resolveRunIdempotencyKey(dbFn, waveKey, mode, slot, nowDate);
  if (idem.replay) {
    return { status: 200, body: { replay: true, run: idem.run } };
  }
  if (idem.inProgress) {
    return { status: 409, body: { error: 'run_already_in_progress', run: idem.run } };
  }
  if (idem.retryLimitExceeded) {
    return { status: 429, body: { error: 'daily_retry_limit_exceeded', run: idem.run } };
  }

  const runKey = idem.runKey;
  const now = nowDate.toISOString();
  const createdRuns = await dbFn('radar_collection_runs?select=id', {
    source_id: wave.sourceId,
    idempotency_key: runKey,
    scheduled_for: now,
    started_at: now,
    state: 'running',
    reserved_cost_usd: 0,
  });
  const run = Array.isArray(createdRuns) ? createdRuns[0] : createdRuns;
  if (!run?.id) throw new Error('run_creation_failed');

  try {
    // Paginated loads (>1,000 rows supported without silent truncation)
    const existingJobs = await dbSelectAll(dbFn, 'radar_jobs?select=id,identity_key,source_url,source_claims,is_closed&order=id.asc');
    const byExactIdentity = new Map();
    const byCanonicalIdentity = new Map();
    const indexCanonical = (canonKey, row) => {
      if (!canonKey) return;
      const list = byCanonicalIdentity.get(canonKey) || [];
      if (!list.some((x) => x.id === row.id)) {
        list.push(row);
        byCanonicalIdentity.set(canonKey, list);
      }
    };
    for (const row of existingJobs) {
      byExactIdentity.set(row.identity_key, row);
      const legacyFromClaims = row.source_claims?.legacy_identity_key;
      if (typeof legacyFromClaims === 'string' && legacyFromClaims) {
        indexCanonical(legacyFromClaims, row);
      }
      const rawKey = String(row.identity_key || '');
      if (rawKey.startsWith('ats:http')) {
        const cleanUrlKey = legacyUrlIdentityKey(rawKey.slice(4));
        if (cleanUrlKey) indexCanonical(cleanUrlKey, row);
      }
      const derivedCanon = deriveCanonicalKeyForExistingRow(row);
      indexCanonical(derivedCanon, row);
    }
    const decisions = await dbSelectAll(dbFn, 'radar_user_decisions?select=job_id,status&order=job_id.asc');
    const suppressedIds = new Set(decisions.filter((d) => ['applied', 'dismissed', 'rejected', 'offer'].includes(d.status)).map((d) => d.job_id));

    const boardStats = [];
    const itemsToIngest = [];
    const touchIds = [];
    const identityConflicts = [];
    const seenMatchedJobIds = new Set();
    const seenEligibleKeys = new Set();

    let rawTotal = 0;
    let eligibleTotal = 0;
    let newCount = 0;
    let updatedCount = 0;
    let reopenedCount = 0;
    let unchangedSkipped = 0;
    let suppressedCount = 0;
    let manualGradCount = 0;
    let okBoards = 0;

    for (const board of wave.boards) {
      try {
        const jobs = await fetchBoard(board, {
          fetchImpl,
          sleepImpl,
          nowMs: nowDate.getTime(),
          maxInlineRetryWaitMs,
          maxPages,
        });
        okBoards++;
        rawTotal += jobs.length;
        let boardEligible = 0;
        for (const j of jobs) {
          if (!isEligibleLocation(j.location) || !isFreshRevision(j.revision) || !isEligibleRole(j.title, j.department)) continue;
          if (j.deadline && isDeadlineExpiredIstanbul(j.deadline, nowDate)) continue;
          const eligV6 = evaluateEligibilityFn({
            title: j.title,
            department: j.department,
            location: j.location,
            descriptionText: j.description || null,
            descriptionAccessible: Boolean(j.description && j.description.length >= 40),
            explicitDeadline: j.deadline || null,
            nowTimestamp: nowDate,
          });
          if (eligV6.status === 'INELIGIBLE') continue;

          boardEligible++;
          eligibleTotal++;

          // Match existing rows safely across canonical key, exact key, and normalized legacy URLs/hosts
          const matchedMap = new Map();
          const exactRow = byExactIdentity.get(j.identity_key);
          if (exactRow) matchedMap.set(exactRow.id, exactRow);
          if (j.legacy_identity_key) {
            const exactLegacy = byExactIdentity.get(j.legacy_identity_key);
            if (exactLegacy) matchedMap.set(exactLegacy.id, exactLegacy);
            for (const r of (byCanonicalIdentity.get(j.legacy_identity_key) || [])) matchedMap.set(r.id, r);
          }
          for (const r of (byCanonicalIdentity.get(j.identity_key) || [])) matchedMap.set(r.id, r);
          const matchedRows = [...matchedMap.values()];

          // Multi-legacy conflict guard: NEVER silently overwrite, merge, or close colliding legacy records!
          if (matchedRows.length > 1) {
            for (const r of matchedRows) {
              seenMatchedJobIds.add(r.id);
              seenEligibleKeys.add(r.identity_key);
            }
            const hasSuppressed = matchedRows.some((r) => suppressedIds.has(r.id));
            if (hasSuppressed) suppressedCount++;
            identityConflicts.push({
              canonical_identity_key: j.identity_key,
              board_key: j.board_key,
              company: j.company,
              title: j.title,
              conflicting_job_ids: matchedRows.map((r) => r.id),
              conflicting_identity_keys: matchedRows.map((r) => r.identity_key),
              has_applied_or_decision: hasSuppressed,
              action: 'preserved_manual_review',
            });
            continue;
          }

          const prev = matchedRows.length === 1 ? matchedRows[0] : undefined;
          const effectiveIdentityKey = prev ? prev.identity_key : j.identity_key;
          seenEligibleKeys.add(effectiveIdentityKey);
          if (prev) seenMatchedJobIds.add(prev.id);

          if (eligV6.manual_review_required) manualGradCount++;

          const waveHash = await sha256Hex(JSON.stringify({
            title: j.title, company: j.company, location: j.location,
            source_url: j.source_url, department: j.department, deadline: j.deadline || '',
          }));

          if (prev && suppressedIds.has(prev.id)) {
            suppressedCount++;
            continue;
          }

          const prevHash = typeof prev?.source_claims?.wave_hash === 'string'
            ? prev.source_claims.wave_hash
            : (typeof prev?.source_claims?.wave1_hash === 'string' ? prev.source_claims.wave1_hash : '');

          const wasClosed = Boolean(prev?.is_closed);
          if (prev && !wasClosed && prevHash === waveHash) {
            unchangedSkipped++;
            touchIds.push(prev.id);
            continue;
          }
          if (prev && wasClosed) reopenedCount++;
          else if (prev) updatedCount++;
          else newCount++;

          itemsToIngest.push({
            provider_job_id: j.provider_job_id,
            raw: { provider: j.provider, board_key: j.board_key, id: j.provider_job_id, title: j.title, location: j.location, url: j.source_url },
            job: {
              identity_key: effectiveIdentityKey,
              title: j.title,
              company: j.company,
              location: j.location,
              work_type: /remote|uzaktan/i.test(j.location) ? 'remote' : 'onsite',
              source_url: j.source_url,
              apply_url: j.source_url,
              description: j.description ? j.description.slice(0, 6000) : `${j.company} — ${j.title} (${j.location})`,
              country_restrictions: null,
              source_claims: {
                wave: waveKey,
                board_key: j.board_key,
                provider: j.provider,
                canonical_identity_key: j.identity_key,
                legacy_identity_key: j.legacy_identity_key,
                wave_hash: waveHash,
                wave1_hash: waveHash,
                graduation_status: eligV6.status,
                deadline_status: eligV6.deadline_status,
                extracted_deadline: eligV6.extracted_deadline,
                sgk_status: eligV6.sgk_status,
                manual_review_required: eligV6.manual_review_required,
                reopened: wasClosed,
              },
              published_at: /^\d{4}-\d{2}-\d{2}/.test(j.revision) ? j.revision : null,
              expires_at: j.deadline ? `${j.deadline}T23:59:59+03:00` : null,
              is_closed: false,
              closure_evidence: null,
            },
          });
        }
        boardStats.push({ company: board.company, board_key: `${board.provider}/${board.slug}`, ok: true, raw: jobs.length, eligible: boardEligible });
      } catch (err) {
        boardStats.push({
          company: board.company,
          board_key: `${board.provider}/${board.slug}`,
          ok: false,
          error_code: err?.code || 'ERROR',
          retry_after_sec: err?.retryAfterSec ?? null,
          error: sanitizeLog(err?.message || 'board_error'),
        });
      }
    }

    const allBoardsSucceeded = okBoards === wave.boards.length && wave.boards.length > 0;
    const state = allBoardsSucceeded ? 'succeeded' : (okBoards > 0 ? 'partial' : 'failed');

    // NEVER compute or execute closures unless EVERY board in the wave succeeded completely!
    const closeIds = [];
    if (allBoardsSucceeded) {
      for (const prev of existingJobs) {
        if (prev.source_claims?.wave === waveKey && !prev.is_closed && !seenMatchedJobIds.has(prev.id) && !seenEligibleKeys.has(prev.identity_key)) {
          closeIds.push(prev.id);
        }
      }
    }

    const metrics = {
      wave: waveKey,
      mode,
      attempt_number: idem.attemptNumber,
      boards_ok: okBoards,
      boards_failed: wave.boards.length - okBoards,
      raw_total: rawTotal,
      eligible_total: eligibleTotal,
      new_count: newCount,
      updated_count: updatedCount,
      reopened_count: reopenedCount,
      closed_count: closeIds.length,
      unchanged_skipped_observations: unchangedSkipped,
      suppressed_applied: suppressedCount,
      identity_conflict_count: identityConflicts.length,
      identity_conflicts: identityConflicts,
      manual_graduation_queue: manualGradCount,
      paid_calls: 0,
      actual_cost_usd: 0,
      boards: boardStats,
    };

    if (state === 'failed') {
      await dbFn(`radar_collection_runs?id=eq.${run.id}`, {
        state: 'failed',
        completed_at: nowDate.toISOString(),
        error_code: 'all_boards_failed',
        metrics,
      }, 'PATCH');
      return { status: 502, body: { ok: false, error: 'all_boards_failed', state: 'failed', metrics } };
    }

    // Single atomic persistence RPC: upserts + touches + closures (ONLY when state === 'succeeded') + run receipt.
    // If this DB write throws, catch marks run failed and returns HTTP 500 — NEVER 'succeeded' and ZERO prior jobs closed.
    const receipt = await dbFn('rpc/radar_ingest_wave_atomic', {
      p_run_id: run.id,
      p_wave: waveKey,
      p_run_key: runKey,
      p_items: itemsToIngest,
      p_touch_ids: touchIds,
      p_close_ids: closeIds,
      p_returned: rawTotal,
      p_state: state,
      p_cost: 0,
      p_metrics: metrics,
    });

    return { status: 200, body: { ok: true, wave: waveKey, mode, run_key: runKey, state, receipt, metrics } };
  } catch (err) {
    await dbFn(`radar_collection_runs?id=eq.${run.id}`, {
      state: 'failed',
      completed_at: new Date().toISOString(),
      error_code: sanitizeLog(err?.message || 'db_write_failed'),
    }, 'PATCH').catch(() => {});
    return { status: 500, body: { ok: false, state: 'failed', error: 'collector_failed', detail: sanitizeLog(err?.message) } };
  }
}

// Official public JSON ATS adapters, filters, content-hash deduplication & Wave 1 runner.
// Zero paid/external actors. No secrets or PII in logs.
import { createHash } from 'node:crypto';
import { identityKey, legacyUrlIdentityKey, safeUrl } from './normalize.mjs';
import {
  isDeadlineExpiredIstanbul,
  istanbulDateString,
  parseRetryAfterSec,
} from './time-retry.mjs';

export { isDeadlineExpiredIstanbul, istanbulDateString, parseRetryAfterSec };

export const BLOCKED_PAID_SOURCES = new Set(['apify_bebity', 'brightdata', 'wellfound']);
export const SUPPORTED_ATS_PROVIDERS = new Set([
  'ashby', 'greenhouse', 'lever', 'smartrecruiters', 'smartrecruiters_tr', 'recruitee', 'workable', 'breezy',
]);

export const WAVE_1_ASHBY_BOARDS = Object.freeze([
  { company: 'Bigger Games', provider: 'ashby', slug: 'biggergames' },
  { company: 'IdeaSoft', provider: 'ashby', slug: 'ideasoft' },
  { company: 'Codeway', provider: 'ashby', slug: 'codeway' },
  { company: 'Photoroom', provider: 'ashby', slug: 'photoroom' },
  { company: 'Zapier', provider: 'ashby', slug: 'zapier' },
  { company: 'Good Job Games', provider: 'ashby', slug: 'good-job-games' },
]);

export function sanitizeLog(value) {
  return String(value ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/(apikey|api_key|token|secret|password|authorization)=([^&\s]+)/gi, '$1=[REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/\+?\d[\d\s-]{8,}\d/g, '[REDACTED_PHONE]')
    .slice(0, 400);
}

export function assertAllowedProvider(provider) {
  if (BLOCKED_PAID_SOURCES.has(provider)) {
    throw new Error(`Paid/external actor source "${provider}" is disabled by Free-tier safety policy`);
  }
  if (!SUPPORTED_ATS_PROVIDERS.has(provider)) {
    throw new Error(`Unsupported ATS provider: ${provider}`);
  }
}

export function endpoint(provider, slug, offset = 0) {
  assertAllowedProvider(provider);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(slug || ''))) {
    throw new Error('Invalid board slug');
  }
  switch (provider) {
    case 'ashby': return `https://api.ashbyhq.com/posting-api/job-board/${slug}`;
    case 'greenhouse': return `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`;
    case 'lever': return `https://api.lever.co/v0/postings/${slug}?mode=json&limit=50&skip=${offset}`;
    case 'smartrecruiters': return `https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=100&offset=${offset}`;
    case 'smartrecruiters_tr': return `https://api.smartrecruiters.com/v1/companies/${slug}/postings?country=tr&limit=100&offset=${offset}`;
    case 'recruitee': return `https://${slug}.recruitee.com/api/offers/`;
    case 'workable': return `https://apply.workable.com/api/v1/widget/accounts/${slug}`;
    case 'breezy': return `https://${slug}.breezy.hr/json`;
    default: throw new Error(`Unsupported ATS provider: ${provider}`);
  }
}

function normText(value) {
  return String(value ?? '').normalize('NFKD').replace(/ı/g, 'i').replace(/İ/g, 'i')
    .replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function normalizeLocation(provider, raw) {
  let loc = raw.location ?? raw.categories?.location ?? '';
  if (loc && typeof loc === 'object') {
    const base = loc.name || ['city', 'region', 'country']
      .map(k => (loc[k] && typeof loc[k] === 'object' ? loc[k].name : loc[k]))
      .filter(Boolean).join(', ');
    return loc.is_remote && !/remote/i.test(base) ? `${base} (Remote)`.trim() : base;
  }
  if (provider === 'recruitee' || provider === 'workable') {
    const parts = [raw.city, raw.country, loc].map(v => String(v || '').trim()).filter(Boolean);
    const seen = new Set();
    const uniq = [];
    for (const p of parts) {
      const k = p.toLowerCase();
      if (!seen.has(k)) { seen.add(k); uniq.push(p); }
    }
    if ((raw.remote || raw.telecommuting) && !uniq.some(p => /remote/i.test(p))) uniq.push('Remote');
    return uniq.join(', ');
  }
  if (provider === 'ashby' && raw.isRemote && !/remote/i.test(String(loc))) {
    return `${loc ? loc + ', ' : ''}Remote`;
  }
  if (provider === 'lever') {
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

export function computeContentHash(job) {
  const payload = JSON.stringify({
    title: job.title,
    company: job.company,
    location: job.location,
    deadline: job.deadline || '',
    apply_url: job.apply_url || job.source_url,
    department: job.department || '',
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function normalizeAtsRecord(provider, slug, company, raw) {
  assertAllowedProvider(provider);
  const baseProvider = provider === 'smartrecruiters_tr' ? 'smartrecruiters' : provider;
  if (provider === 'ashby' && raw.isListed === false) return null;
  let sourceUrl = raw.absolute_url || raw.hostedUrl || raw.jobUrl || raw.careers_url || raw.url;
  if (baseProvider === 'smartrecruiters' && raw.id) {
    sourceUrl = `https://jobs.smartrecruiters.com/${slug}/${raw.id}`;
  }
  const cleanUrl = safeUrl(sourceUrl);
  if (!cleanUrl) throw new Error('Invalid or unsafe job URL');
  const jobId = String(raw.id || raw.shortcode || (provider === 'ashby' ? new URL(cleanUrl).pathname.replace(/\/+$/, '').split('/').pop() : ''));
  const title = String(raw.title || raw.text || raw.name || '').replace(/\s+/g, ' ').trim();
  if (!jobId || !title) throw new Error('Missing posting ID or title');
  const location = normalizeLocation(baseProvider, raw);
  const department = String(
    raw.department?.label || raw.department || raw.team || raw.categories?.department || raw.categories?.team ||
    (Array.isArray(raw.departments) ? raw.departments.map(d => d?.name || d).filter(Boolean).join(', ') : '')
  ).trim();
  const rawDeadline = String(raw.applicationDeadline || raw.closingDate || raw.close_at || '');
  const deadline = /^\d{4}-\d{2}-\d{2}/.test(rawDeadline) ? rawDeadline.slice(0, 10) : '';
  const revision = String(raw.updated_at || raw.updatedAt || raw.releasedDate || raw.publishedAt || raw.published_on || raw.published_date || '');
  const requisition = String(raw.requisition_id || raw.refNumber || raw.shortcode || '');
  const job = {
    provider,
    board_key: `${provider}/${slug}`,
    provider_job_id: jobId,
    company,
    title,
    location,
    department,
    source_url: cleanUrl,
    apply_url: cleanUrl,
    deadline,
    revision,
    requisition,
    identity_key: identityKey({ source: provider, sourceId: jobId, company, boardSlug: slug, url: cleanUrl, applyUrl: cleanUrl }),
    legacy_identity_key: legacyUrlIdentityKey(cleanUrl),
  };
  job.content_hash = computeContentHash(job);
  return job;
}

export async function collectBoard({ company, provider, slug }, options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    timeoutMs = 18000,
    maxPages = provider === 'lever' ? 20 : 10,
    nowMs = Date.now(),
  } = options;
  assertAllowedProvider(provider);
  const baseProvider = provider === 'smartrecruiters_tr' ? 'smartrecruiters' : provider;
  const pageSize = provider === 'lever' ? 50 : 100;
  const jobs = new Map();
  let fetchedRawCount = 0;

  for (let page = 0; page < maxPages; page++) {
    const offset = page * pageSize;
    const url = endpoint(provider, slug, offset);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Request timeout')), timeoutMs);
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        headers: { Accept: 'application/json', 'User-Agent': 'JobHunterLocal/2.0 (official public ATS check)' },
        signal: controller.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError' || /timeout/i.test(String(err?.message))) {
        const e = new Error('Timeout fetching ATS feed'); e.code = 'TIMEOUT'; throw e;
      }
      const e = new Error(sanitizeLog(err?.message || 'Network error')); e.code = 'NETWORK_ERROR'; throw e;
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 429) {
      const retryAfter = parseRetryAfterSec(res.headers?.get?.('retry-after'), nowMs, 3600);
      const e = new Error(`Rate limited (HTTP 429); retry after ${retryAfter}s`);
      e.code = 'RATE_LIMITED'; e.status = 429; e.retryAfterSec = retryAfter; throw e;
    }
    if (res.status < 200 || res.status >= 300) {
      const e = new Error(`HTTP ${res.status}`); e.code = 'HTTP_ERROR'; e.status = res.status; throw e;
    }

    let data;
    try { data = await res.json(); }
    catch { const e = new Error('Malformed JSON payload'); e.code = 'BAD_JSON'; throw e; }

    let rawList, total = null;
    if (baseProvider === 'lever' || baseProvider === 'breezy') {
      rawList = data;
    } else {
      const key = { greenhouse: 'jobs', smartrecruiters: 'content', ashby: 'jobs', recruitee: 'offers', workable: 'jobs' }[baseProvider];
      rawList = data?.[key];
      const rawTotal = baseProvider === 'smartrecruiters' ? data?.totalFound : (provider === 'greenhouse' ? data?.meta?.total : null);
      total = rawTotal != null && rawTotal !== '' && !Number.isNaN(Number(rawTotal)) ? Number(rawTotal) : null;
    }
    if (!Array.isArray(rawList)) {
      const e = new Error('Unexpected ATS listing schema'); e.code = 'BAD_SCHEMA'; throw e;
    }
    fetchedRawCount += rawList.length;

    for (const raw of rawList) {
      const item = normalizeAtsRecord(provider, slug, company, raw);
      if (!item) continue;
      if (jobs.has(item.identity_key)) {
        const e = new Error('Duplicate posting ID or repeated pagination page'); e.code = 'DUPLICATE_ID'; throw e;
      }
      jobs.set(item.identity_key, item);
    }

    if (['ashby', 'greenhouse', 'recruitee', 'workable', 'breezy'].includes(provider)) {
      if (provider === 'greenhouse' && typeof total === 'number' && total !== rawList.length) {
        const e = new Error(`Incomplete Greenhouse feed (meta.total=${total}, returned=${rawList.length})`);
        e.code = 'INCOMPLETE_FEED'; throw e;
      }
      return [...jobs.values()];
    }
    if (typeof total === 'number' && fetchedRawCount >= total) return [...jobs.values()];
    if (rawList.length < pageSize) {
      if (typeof total === 'number' && fetchedRawCount < total) {
        const e = new Error(`Incomplete paginated ATS feed (expected=${total}, returned=${fetchedRawCount})`);
        e.code = 'INCOMPLETE_FEED'; throw e;
      }
      return [...jobs.values()];
    }
  }
  const e = new Error('Page budget exceeded; incomplete feed'); e.code = 'PAGE_BUDGET'; throw e;
}

export function isEligibleLocation(location) {
  const loc = normText(location).replace(/[^a-z0-9]/g, '');
  if (loc.includes('istanbul')) return true;
  const isRemote = loc.includes('remote') || loc.includes('uzaktan');
  const allowsTr = ['turkey', 'turkiye', 'worldwide', 'anywhereintheworld', 'dunyageneli'].some(t => loc.includes(t));
  return isRemote && allowsTr;
}

export function isFreshRevision(revision, minYear = 2025) {
  const m = String(revision || '').trim().match(/^(\d{4})-/);
  return !m || Number(m[1]) >= minYear;
}

export function isEligibleRole(title, department = '') {
  const t = normText(`${title} ${department}`);
  const studentPattern = /\b(intern(ship)?s?|staj\w*|smart start|working student|part.?time|trainee\w*|graduate program\w*|career days|gelisim program\w*|case competition|vaka yaris\w*)\b/;
  if (!studentPattern.test(normText(title))) return { ok: false, reason: 'not_early_talent' };
  if (/\b20(?:0\d|1\d|2[0-5])\b/.test(title)) return { ok: false, reason: 'stale_year_in_title' };
  if (/\b(accounting|accountant|muhasebe\w*|audit\w*|denetim\w*|fp&a|treasury|hazine|tax|vergi|payroll|bordro|talent acquisition|legal|hukuk|videographer|web design|design internship|software engineer\w*|backend|frontend|devops|qa engineer\w*|full.?stack|android developer|ios developer|mobile developer|game developer|unity developer|software developer)\b|\/\s*design\b/.test(t)) {
    return { ok: false, reason: 'excluded_function' };
  }
  const financeOrHr = /\b(financ(e|ial)|finans\w*|hr|human resources|insan kaynaklari|people experience|people operations)\b/;
  const targetBusiness = /\b(product|urun|growth|buyume|marketing|pazarlama|strategy|strateji|consulting|danismanlik|commercial|ticari|business development|is gelistirme|supply chain|tedarik|operations|operasyon|analytics|analitik|pricing|fiyatlandirma|revenue|customer|cx|brand|marka|category|e.?commerce|project|digital)\b/;
  if (financeOrHr.test(t) && !targetBusiness.test(t)) return { ok: false, reason: 'excluded_finance_or_hr' };
  return { ok: true, reason: 'eligible_business_role' };
}

export function assessGraduation(text = '') {
  const t = normText(text);
  const years = new Set((t.match(/20(?:2[4-9]|3[0-1])/g) || []));
  const strict = /\b(only|yalnizca|must graduate|mezuniyet sarti)\b/.test(t);
  if (strict && years.size > 0 && !years.has('2028') && /(graduat|mezun)/.test(t)) {
    return { status: 'conflict', manual_review_required: true, note: 'Haziran 2028 ile olası uyuşmazlık · koşulu doğrula' };
  }
  if (years.has('2028') && /(business administration|isletme)/.test(t) && /(graduat|mezun)/.test(t)) {
    return { status: 'compatible', manual_review_required: false, note: '2028 ve İşletme metinde doğrulandı' };
  }
  // Never drop uncertain graduation requirements; route to manual verification queue.
  return { status: 'uncertain', manual_review_required: true, note: 'Mezuniyet şartı belirsiz · manuel doğrulama kuyruğunda' };
}

export function evaluateJob(job, options = {}) {
  const { appliedKeys = new Set(), appliedUrls = new Set(), description = '', nowIso = '2026-12-15', nowTimestamp = null } = options;
  if (appliedKeys.has(job.identity_key) || (job.legacy_identity_key && appliedKeys.has(job.legacy_identity_key)) || appliedUrls.has(job.source_url)) {
    return { accepted: false, reason: 'already_applied', manual_review_required: false, graduation: null };
  }
  if (!isFreshRevision(job.revision)) {
    return { accepted: false, reason: 'stale_revision', manual_review_required: false, graduation: null };
  }
  if (job.deadline) {
    const expired = nowTimestamp
      ? isDeadlineExpiredIstanbul(job.deadline, nowTimestamp)
      : (job.deadline < nowIso);
    if (expired) {
      return { accepted: false, reason: 'expired_deadline', manual_review_required: false, graduation: null };
    }
  }
  const role = isEligibleRole(job.title, job.department);
  if (!role.ok) {
    return { accepted: false, reason: role.reason, manual_review_required: false, graduation: null };
  }
  if (!isEligibleLocation(job.location)) {
    return { accepted: false, reason: 'location_mismatch', manual_review_required: false, graduation: null };
  }
  const graduation = assessGraduation(`${job.title} ${description}`);
  return {
    accepted: true,
    reason: graduation.manual_review_required ? 'manual_graduation_verification' : 'eligible',
    manual_review_required: graduation.manual_review_required,
    graduation,
  };
}

export function reconcileBoard(prevState = {}, currentJobs = [], options = {}) {
  const oldActive = prevState.active || {};
  const oldMissing = prevState.missing || {};
  const oldRetired = prevState.retired || {};
  const nextActive = {};
  const nextMissing = {};
  const nextRetired = { ...oldRetired };
  const events = [];
  const observationsToCreate = [];
  const manualVerificationQueue = [];
  const seenKeys = new Set();

  for (const job of currentJobs) {
    if (seenKeys.has(job.identity_key)) continue;
    seenKeys.add(job.identity_key);
    const evalResult = evaluateJob(job, options);
    if (!evalResult.accepted) continue;

    nextActive[job.identity_key] = job;
    if (evalResult.manual_review_required) {
      manualVerificationQueue.push({ ...job, graduation: evalResult.graduation });
    }

    const prev = oldActive[job.identity_key] || oldMissing[job.identity_key];
    if (nextRetired[job.identity_key]) {
      delete nextRetired[job.identity_key];
      events.push({ type: 'reopened', job });
      observationsToCreate.push({ type: 'reopened', job });
    } else if (!prev) {
      events.push({ type: 'new', job });
      observationsToCreate.push({ type: 'new', job });
    } else if (prev.content_hash !== job.content_hash) {
      const eventType = prev.deadline !== job.deadline ? 'deadline_changed' : 'updated';
      events.push({ type: eventType, job, previous_hash: prev.content_hash });
      observationsToCreate.push({ type: eventType, job });
    } else {
      // Unchanged content_hash -> ZERO new observation record!
      events.push({ type: 'unchanged', job });
    }
  }

  // Track closures ONLY across complete successful scans: 1 absence = missing_once, 2 absences = closed_candidate.
  const previousKeys = new Set([...Object.keys(oldActive), ...Object.keys(oldMissing)]);
  for (const key of previousKeys) {
    if (nextActive[key]) continue;
    if (oldMissing[key]) {
      nextRetired[key] = oldMissing[key];
      events.push({ type: 'closed_candidate', job: oldMissing[key] });
    } else {
      nextMissing[key] = oldActive[key];
      events.push({ type: 'missing_once', job: oldActive[key] });
    }
  }

  return {
    state: { active: nextActive, missing: nextMissing, retired: nextRetired },
    events,
    observationsToCreate,
    manualVerificationQueue,
  };
}

export async function runWave(boards, prevStates = {}, options = {}) {
  const { nowMs = Date.now() } = options;
  const nextStates = { ...prevStates };
  const results = [];
  let totalObservations = 0;

  for (const board of boards) {
    const key = `${board.provider}/${board.slug}`;
    const prev = prevStates[key] || {};
    if (prev.backoffUntilMs && nowMs < prev.backoffUntilMs) {
      results.push({ board: key, company: board.company, status: 'backoff_skipped', error: null, observations: 0, manualReviewCount: 0 });
      continue;
    }
    try {
      const collected = await collectBoard(board, options);
      const reconciled = reconcileBoard(prev, collected, options);
      nextStates[key] = { ...reconciled.state, lastSuccessAt: new Date(nowMs).toISOString(), lastError: null, backoffUntilMs: null };
      totalObservations += reconciled.observationsToCreate.length;
      results.push({
        board: key,
        company: board.company,
        status: 'ok',
        rawCount: collected.length,
        eligibleCount: Object.keys(reconciled.state.active).length,
        observations: reconciled.observationsToCreate.length,
        manualReviewCount: reconciled.manualVerificationQueue.length,
        events: reconciled.events,
        manualVerificationQueue: reconciled.manualVerificationQueue,
      });
    } catch (err) {
      // Preserve previous good state intact; NEVER infer closure on failure.
      const backoffUntilMs = err?.code === 'RATE_LIMITED' ? nowMs + (err.retryAfterSec || 3600) * 1000 : null;
      nextStates[key] = { ...prev, lastError: sanitizeLog(err?.message || 'Unknown error'), lastErrorCode: err?.code || 'ERROR', backoffUntilMs };
      results.push({
        board: key,
        company: board.company,
        status: err?.code === 'RATE_LIMITED' ? 'rate_limited' : 'error',
        errorCode: err?.code || 'ERROR',
        error: sanitizeLog(err?.message || 'Unknown error'),
        observations: 0,
        manualReviewCount: 0,
      });
    }
  }
  return { states: nextStates, results, totalObservations };
}

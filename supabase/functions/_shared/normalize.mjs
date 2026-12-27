// Shared pure helpers for future Edge Function adapters. No network or secrets.
const TRACKING_PARAM_RE = /^(utm_.*|trk|trackingId|refId|ref|source|src|gh_src|lever-source|lever-origin|lever-via|fbclid|gclid|mc_cid|mc_eid|iis|iisn|_l|hsCtaTracking|hsmi|hsa_.*)$/i;

export function safeUrl(value) {
  try {
    const u = new URL(value);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null;
    u.hash = '';
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAM_RE.test(key)) u.searchParams.delete(key);
    }
    u.searchParams.sort();
    return u.toString();
  } catch { return null; }
}

export function linkedinId(value) {
  const url = safeUrl(value);
  if (!url) return null;
  const u = new URL(url);
  if (!/(^|\.)linkedin\.com$/i.test(u.hostname)) return null;
  const pathId = u.pathname.match(/\/jobs\/view\/(?:[^/]*-)?(\d+)\/?$/)?.[1];
  return pathId || (/^\d+$/.test(u.searchParams.get('currentJobId') || '') ? u.searchParams.get('currentJobId') : null);
}

function normKeyPart(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/ı/g, 'i')
    .replace(/İ/g, 'i')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function extractAtsIdentityFromUrl(value) {
  const clean = safeUrl(value);
  if (!clean) return null;
  const u = new URL(clean);
  const parts = u.pathname.split('/').filter(Boolean);
  if (['jobs.lever.co', 'jobs.eu.lever.co'].includes(u.hostname) && parts.length >= 2) {
    return { provider: 'lever', board: normKeyPart(parts[0]), jobId: parts[1] };
  }
  if (u.hostname === 'jobs.ashbyhq.com' && parts.length >= 2) {
    return { provider: 'ashby', board: normKeyPart(parts[0]), jobId: parts[1] };
  }
  if (u.hostname === 'jobs.smartrecruiters.com' && parts.length >= 2) {
    return { provider: 'smartrecruiters', board: normKeyPart(parts[0]), jobId: parts[1].split('-')[0] };
  }
  if (/(^|\.)greenhouse\.io$/.test(u.hostname)) {
    const ghJid = u.searchParams.get('gh_jid');
    if (parts.length >= 3 && parts[1] === 'jobs') {
      return { provider: 'greenhouse', board: normKeyPart(parts[0]), jobId: parts[2] };
    }
    if (ghJid && /^\d+$/.test(ghJid)) {
      return { provider: 'greenhouse', board: normKeyPart(parts[0] || u.hostname), jobId: ghJid };
    }
  }
  if (u.hostname.endsWith('.recruitee.com') && parts.length >= 2 && parts[0] === 'o') {
    return { provider: 'recruitee', board: normKeyPart(u.hostname.split('.')[0]), jobId: parts[1] };
  }
  if (u.hostname === 'apply.workable.com' && parts.length >= 2 && parts[0] === 'j') {
    return { provider: 'workable', board: 'workable', jobId: parts[1] };
  }
  if (u.hostname === 'apply.workable.com' && parts.length >= 3 && parts[1] === 'j') {
    return { provider: 'workable', board: normKeyPart(parts[0]), jobId: parts[2] };
  }
  if (u.hostname.endsWith('.breezy.hr') && parts.length >= 2 && parts[0] === 'p') {
    return { provider: 'breezy', board: normKeyPart(u.hostname.split('.')[0]), jobId: parts[1].split('-')[0] };
  }
  return null;
}

export function legacyUrlIdentityKey(url) {
  const clean = safeUrl(url);
  return clean ? `ats:${clean}` : null;
}

export function identityKey({ source, sourceId, company, boardSlug, url, applyUrl }) {
  const li = linkedinId(url) || linkedinId(applyUrl);
  if (li) return `linkedin:${li}`;
  const baseProvider = source === 'smartrecruiters_tr' ? 'smartrecruiters' : String(source || '').toLowerCase();
  const knownAts = new Set(['ashby', 'greenhouse', 'lever', 'smartrecruiters', 'recruitee', 'workable', 'breezy', 'rss', 'personio_xml']);
  if (knownAts.has(baseProvider) && sourceId && (boardSlug || company)) {
    return `ats:${baseProvider}:${normKeyPart(boardSlug || company)}:${String(sourceId).trim()}`;
  }
  const atsFromApply = extractAtsIdentityFromUrl(applyUrl);
  if (atsFromApply) {
    return `ats:${atsFromApply.provider}:${atsFromApply.board}:${atsFromApply.jobId}`;
  }
  const atsFromUrl = extractAtsIdentityFromUrl(url);
  if (atsFromUrl) {
    return `ats:${atsFromUrl.provider}:${atsFromUrl.board}:${atsFromUrl.jobId}`;
  }
  const canonical = safeUrl(url);
  if (canonical) return `url:${canonical}`;
  if (source && sourceId) return `source:${source}:${sourceId}`;
  throw new Error('A trustworthy job URL or source id is required');
}

function nonempty(...values) { return values.find(v => typeof v === 'string' && v.trim())?.trim() || ''; }
function dateOrNull(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(+date) ? null : date.toISOString();
}

export function normalizeLinkedin(provider, raw) {
  if (!['apify_bebity', 'brightdata'].includes(provider)) throw new Error('Unsupported LinkedIn provider');
  const title = nonempty(raw.title, raw.job_title);
  const company = nonempty(raw.companyName, raw.company_name);
  const url = safeUrl(nonempty(raw.jobUrl, raw.url));
  if (!title || !company || !url) throw new Error('Missing title, company or valid URL');
  const applyUrl = safeUrl(nonempty(raw.applyUrl, raw.apply_link, raw.application_url));
  const description = nonempty(raw.description, raw.job_description_formatted, raw.job_summary);
  return {
    identity_key: identityKey({ source: provider, sourceId: raw.id || raw.job_posting_id, url, applyUrl }),
    title, company, source_url: url, apply_url: applyUrl,
    location: nonempty(raw.location, raw.job_location),
    work_type: nonempty(raw.workType, raw.work_type) || 'unknown',
    description,
    // Provider label is not proof of hiring eligibility. Codex evaluates it.
    country_restrictions: null,
    published_at: dateOrNull(raw.publishedAt || raw.job_posted_date),
    is_closed: raw.jobState === 'CLOSED',
    description_quality: description.length >= 300 ? 'present' : 'short_or_missing',
    source: provider,
  };
}

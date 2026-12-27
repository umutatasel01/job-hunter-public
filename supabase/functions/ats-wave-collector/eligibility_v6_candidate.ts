// ats-wave-collector v6 CANDIDATE — Eligibility, YTÜ SGK & Istanbul Deadline Engine (LOCAL CANDIDATE — NOT DEPLOYED)
// Preserves Supabase Free Tier ($0), Vault S2S, advisory lock, content-hash delta guard & applied suppression.

export type EligibilityStatus = "ELIGIBLE" | "LIKELY_ELIGIBLE" | "UNCERTAIN" | "INELIGIBLE";

export type DeadlineStatus = "EXPLICIT_DATE" | "ROLLING" | "DEADLINE_UNKNOWN" | "EXPIRED";

export type SgkStatus =
  | "YTU_VOLUNTARY_ELIGIBLE_10_30_DAYS"
  | "COMPANY_SGK_CONFIRMED"
  | "MANUAL_VERIFY_SGK"
  | "SGK_CONFLICT";

export interface EligibilityResult {
  status: EligibilityStatus;
  deadline_status: DeadlineStatus;
  extracted_deadline: string | null;
  sgk_status: SgkStatus;
  sgk_note: string;
  expected_class_at_start: 3 | 4;
  manual_review_required: boolean;
  reasons: string[];
  evidence_snippets: string[];
}

export function normText(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/ı/g, "i")
    .replace(/İ/g, "i")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

const BUSINESS_DEPT_RE =
  /\b(product|urun|strategy|strateji|consulting|danismanlik|marketing|pazarlama|brand|marka|growth|buyume|commercial|ticari|business development|is gelistirme|business analysis|is analizi|category|kategori|analytics|analitik|insights|pricing|rgm|operations|operasyon|supply chain|tedarik|customer|cx|sales|satis|e.?commerce|digital)\b/;

const FINANCE_HR_HEAVY_RE =
  /\b(accounting|accountant|muhasebe\w*|audit\w*|denetim\w*|tax|vergi|treasury|hazine|payroll|bordro|human resources|insan kaynaklari|hr intern|hr trainee|talent acquisition|recruiter|ise alim|financial controlling|mali kontrol|statutory)\b/;

const HARD_TECH_EXCL_RE =
  /\b(software engineer\w*|backend|frontend|devops|qa engineer\w*|full.?stack|android developer|ios developer|mobile developer|game developer|unity developer|software developer|ai & engineering|design internship)\b|\/\s*design\b/;

const MANDATORY_CS_RE =
  /(?:majoring in|degree in|studying|must be.*in)\s+(?:computer science|computer engineering|software engineering|electrical engineering|bilgisayar muhendisligi)/;

const PREFERRED_CS_RE =
  /(?:computer science|computer engineering|engineering)\s+(?:preferred|a plus|nice to have|tercihen)/;

const ROLLING_RE =
  /\b(rolling(?: basis| applications?)?|until filled|reviewed on a rolling|continuous intake|basvurular degerlendirildikce|acik kaldigi surece|yil boyu acik)\b/;

const MONTH_MAP: Record<string, string> = {
  january: "01", jan: "01", ocak: "01",
  february: "02", feb: "02", subat: "02",
  march: "03", mar: "03", mart: "03",
  april: "04", apr: "04", nisan: "04",
  may: "05", mayis: "05",
  june: "06", jun: "06", haziran: "06",
  july: "07", jul: "07", temmuz: "07",
  august: "08", aug: "08", agustos: "08",
  september: "09", sep: "09", sept: "09", eylul: "09",
  october: "10", oct: "10", ekim: "10",
  november: "11", nov: "11", kasim: "11",
  december: "12", dec: "12", aralik: "12",
};

function parseDeadlineIso(raw: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim();
  const iso = s.match(/^(202[6-9]-\d{2}-\d{2})/);
  if (iso) return iso[1];
  const dmy = normText(s).match(/^(\d{1,2})\s+([a-z]+)\s+(202[6-9])$/);
  if (dmy && MONTH_MAP[dmy[2]]) {
    return `${dmy[3]}-${MONTH_MAP[dmy[2]]}-${dmy[1].padStart(2, "0")}`;
  }
  return null;
}

export function isExpiredInIstanbul(deadlineIso: string | null, nowInput?: string | Date): boolean {
  if (!deadlineIso) return false;
  const nowMs = nowInput instanceof Date ? nowInput.getTime() : (nowInput ? Date.parse(nowInput) : Date.now());
  if (Number.isNaN(nowMs)) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(deadlineIso)) {
    const cutoffMs = Date.parse(`${deadlineIso}T23:59:59+03:00`);
    return nowMs > cutoffMs;
  }
  const explicitMs = Date.parse(deadlineIso);
  return !Number.isNaN(explicitMs) && nowMs > explicitMs;
}

function snippetAround(raw: string, re: RegExp): string | null {
  const m = raw.match(re);
  if (!m || m.index === undefined) return null;
  const start = Math.max(0, m.index - 45);
  const end = Math.min(raw.length, m.index + m[0].length + 65);
  return raw.slice(start, end).replace(/\s+/g, " ").trim();
}

export function expectedClassAtStart(tAll: string): 3 | 4 {
  // Strip graduation-context mentions so "Haziran 2028 mezunlarına uygun" / "graduating June 2028"
  // is NEVER misread as a June 2028 internship start date!
  const startContext = tAll
    .replace(/\b(?:graduat(?:ing|e|ion)\s+(?:in\s+|by\s+|date\s*(?:of|:)?\s*)?(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|ocak|subat|mart|nisan|mayis|haziran|temmuz|agustos|eylul|ekim|kasim|aralik)[a-z]*\s+)?202[6-9])\b/g, " ")
    .replace(/\b(?:class of\s+(?:[a-z]+\s+)?202[6-9])\b/g, " ")
    .replace(/\b(?:(?:ocak|subat|mart|nisan|mayis|haziran|temmuz|agustos|eylul|ekim|kasim|aralik|january|february|march|april|may|june|july|august|september|october|november|december)\s+202[6-9]\s+mezun\w*)\b/g, " ")
    .replace(/\b(?:202[6-9]\s+mezun\w*)\b/g, " ");

  return /(fall|autumn|eylul|ekim|kasim|aralik)\s*2027|(spring|bahar)\s*2028|(?:ocak|subat|mart|nisan|mayis|haziran)\s*2028\s*(?:start|baslangic|donem|intake|staj|intern)|2027[-/]2028/.test(startContext)
    ? 4
    : 3;
}

export function evaluateYtuSgk(tAll: string): { sgk_status: SgkStatus; sgk_note: string; requires_manual: boolean } {
  const companyCoversSgk = /\b(sgk.*(?:sirket|firma|kurum|tarafindan|karsilanir|yapilir)|company (?:covers|provides) (?:sgk|social security)|full.?time payroll|paid working student contract)\b/.test(tAll);
  const mandatorySchoolSgkOnly = /\b(zorunlu staj belgesi|mandatory internship (?:only|required)|okul tarafindan sgk|universite sgk.*zorunlu|sgk.*sirket.*karsilamaz|only compulsory internship)\b/.test(tAll);

  // Extract explicit business days / weeks / months duration
  const daysMatch = tAll.match(/\b(\d{1,3})\s*(?:is gunu|business days?|working days?)\b/);
  const weeksMatch = tAll.match(/\b(\d{1,2})\s*(?:hafta|weeks?)\b/);
  const monthsMatch = tAll.match(/\b(\d{1,2})\s*(?:ay|aylik|months?)\b/);

  let workDays: number | null = null;
  if (daysMatch) workDays = Number(daysMatch[1]);
  else if (weeksMatch) workDays = Number(weeksMatch[1]) * 5;
  else if (monthsMatch) workDays = Number(monthsMatch[1]) * 20;

  const isLongTerm =
    (workDays !== null && workDays >= 40) ||
    /\b(uzun donem|long.?term|working student|part.?time student|6 ay|12 ay|yil boyu)\b/.test(tAll);

  // < 10 business days: below YTÜ voluntary internship minimum (10 business days) -> MANUAL_VERIFY_SGK
  if (workDays !== null && workDays < 10 && !isLongTerm) {
    if (companyCoversSgk) {
      return {
        sgk_status: "COMPANY_SGK_CONFIRMED",
        sgk_note: `Kısa dönem (${workDays} iş günü, <10 iş günü YTÜ isteğe bağlı alt sınırı); şirket SGK kapsamı metinde belirtilmiş.`,
        requires_manual: false,
      };
    }
    return {
      sgk_status: "MANUAL_VERIFY_SGK",
      sgk_note: `Belirtilen süre (${workDays} iş günü) YTÜ isteğe bağlı staj SGK alt sınırının (10–30 iş günü) altında; SGK kapsamı ve uygunluk manuel teyit edilmeli.`,
      requires_manual: true,
    };
  }

  // Explicit 10-30 business day voluntary internship window covered by YTÜ voluntary SGK
  if (workDays !== null && workDays >= 10 && workDays <= 30 && !isLongTerm) {
    return {
      sgk_status: "YTU_VOLUNTARY_ELIGIBLE_10_30_DAYS",
      sgk_note: "YTÜ isteğe bağlı staj SGK kapsamında (10–30 iş günü); evraklar başlangıçtan en geç 10 gün önce teslim edilmeli.",
      requires_manual: false,
    };
  }

  // 31-39 business days: exceeds YTÜ 30-day voluntary cap, below 40+ long-term threshold -> MANUAL_VERIFY_SGK
  if (workDays !== null && workDays >= 31 && workDays <= 39 && !isLongTerm) {
    if (companyCoversSgk) {
      return {
        sgk_status: "COMPANY_SGK_CONFIRMED",
        sgk_note: `Belirtilen süre (${workDays} iş günü) YTÜ 30 iş günü tavanını aşıyor ancak şirket SGK kapsamı metinde belirtilmiş.`,
        requires_manual: false,
      };
    }
    return {
      sgk_status: "MANUAL_VERIFY_SGK",
      sgk_note: `Belirtilen süre (${workDays} iş günü; 31–39 iş günü aralığı) YTÜ isteğe bağlı staj SGK tavanını (10–30 iş günü) aşıyor; şirket SGK teyidi veya gün kapsamı manuel doğrulanmalı.`,
      requires_manual: true,
    };
  }

  // 40+ business days / long-term programs require company SGK confirmation
  if (isLongTerm) {
    if (companyCoversSgk) {
      return {
        sgk_status: "COMPANY_SGK_CONFIRMED",
        sgk_note: "40+ iş günü / uzun dönem programda şirket SGK kapsamı metinde belirtilmiş.",
        requires_manual: false,
      };
    }
    if (mandatorySchoolSgkOnly) {
      return {
        sgk_status: "MANUAL_VERIFY_SGK",
        sgk_note: "40+ iş günü / uzun dönem programda okul SGK'sı istendiği görülüyor; şirket SGK'sı teyit edilmeli (YTÜ isteğe bağlı SGK 10–30 iş günü ile sınırlıdır).",
        requires_manual: true,
      };
    }
    return {
      sgk_status: "MANUAL_VERIFY_SGK",
      sgk_note: "40+ iş günü / uzun dönem program; şirket SGK teyidi gerekli (YTÜ isteğe bağlı staj SGK'sı 10–30 iş günü ve başlangıçtan en geç 10 gün önce evrak şartına tabidir).",
      requires_manual: true,
    };
  }

  if (companyCoversSgk) {
    return {
      sgk_status: "COMPANY_SGK_CONFIRMED",
      sgk_note: "Şirket SGK kapsamı metinde doğrulandı.",
      requires_manual: false,
    };
  }

  // Unclear SGK -> NEVER mark INELIGIBLE; route to MANUAL_VERIFY_SGK
  return {
    sgk_status: "MANUAL_VERIFY_SGK",
    sgk_note: "SGK kapsamı ve iş günü süresi metinde belirsiz; YTÜ isteğe bağlı staj (10–30 iş günü, başlangıçtan en geç 10 gün önce evrak) veya şirket SGK'sı manuel teyit edilmeli.",
    requires_manual: true,
  };
}

function hasGraduation2027Conflict(tAll: string): boolean {
  // Explicitly separate graduation requirement from internship START date (e.g., "July 2027 start" != "graduating in July 2027")
  const explicitGrad2027 =
    /\b(?:graduat(?:ing|e|ion)\s+(?:in\s+|date\s*(?:of|:)?\s*)?(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+)?2027|must graduate\s+(?:in\s+|by\s+)?(?:[a-z]+\s+)?2027|class of 2027 only|2027 graduates? only|only 2027 graduates?|yalnizca 2027 mezun|sadece 2027 mezun|2027 yilinda mezun|temmuz 2027 mezun|haziran 2027 mezun|2027 only(?:\s+graduat\w*)?)\b/.test(tAll);

  if (!explicitGrad2027) return false;
  // If 2028 graduates are ALSO explicitly accepted (e.g. "2027 or 2028 graduates"), not a conflict
  const alsoAccepts2028 =
    /\b(?:2027\s*(?:or|\/|ve|veya|-)\s*2028|class of 2028|haziran 2028|june 2028|2028 mezun|2028 graduates?)\b/.test(tAll);
  return !alsoAccepts2028;
}

export function evaluateEligibilityV6(params: {
  title: string;
  department: string;
  location: string;
  descriptionText?: string | null;
  descriptionAccessible: boolean;
  explicitDeadline?: string | null;
  nowTimestamp?: string | Date;
}): EligibilityResult {
  const rawDesc = String(params.descriptionText ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const tTitle = normText(`${params.title} ${params.department}`);
  const tAll = normText(`${params.title} ${params.department} ${rawDesc}`);
  const loc = normText(params.location);
  const evidence: string[] = [];
  const reasons: string[] = [];

  // Deadline extraction (Istanbul TZ aware + explicit ROLLING distinction)
  const dlMatch = rawDesc.match(/(?:deadline|son ba[şs]vuru|apply by|until)[:\s]+([0-9]{1,2}\s+[A-Za-zÇĞİÖŞÜçğıöşü]+\s+202[6-9]|202[6-9]-[0-9]{2}-[0-9]{2})/i);
  const rawDeadlineStr = params.explicitDeadline || (dlMatch ? dlMatch[1].trim() : null);
  const normalizedDeadlineIso = parseDeadlineIso(rawDeadlineStr);
  let deadline_status: DeadlineStatus = "DEADLINE_UNKNOWN";
  if (rawDeadlineStr) {
    deadline_status = isExpiredInIstanbul(normalizedDeadlineIso || rawDeadlineStr, params.nowTimestamp)
      ? "EXPIRED"
      : "EXPLICIT_DATE";
  } else if (ROLLING_RE.test(tAll)) {
    deadline_status = "ROLLING";
  }
  const extracted_deadline = normalizedDeadlineIso || rawDeadlineStr;

  const sgk = evaluateYtuSgk(tAll);

  // Expected class at program start for June 2028 graduate (contextually separated from graduation date!)
  const expected_class_at_start: 3 | 4 = expectedClassAtStart(tAll);

  // 0. Expired explicit deadline in Europe/Istanbul
  if (deadline_status === "EXPIRED") {
    return {
      status: "INELIGIBLE",
      deadline_status,
      extracted_deadline,
      sgk_status: sgk.sgk_status,
      sgk_note: sgk.sgk_note,
      expected_class_at_start,
      manual_review_required: false,
      reasons: ["İstanbul saat dilimine (UTC+3) göre kesin son başvuru tarihi geçmiş"],
      evidence_snippets: [String(extracted_deadline)],
    };
  }

  // 1. Hard department / tech exclusion
  if (HARD_TECH_EXCL_RE.test(tTitle)) {
    const s = snippetAround(`${params.title} ${params.department}`, HARD_TECH_EXCL_RE);
    if (s) evidence.push(s);
    return {
      status: "INELIGIBLE",
      deadline_status,
      extracted_deadline,
      sgk_status: sgk.sgk_status,
      sgk_note: sgk.sgk_note,
      expected_class_at_start,
      manual_review_required: false,
      reasons: ["Öncelik dışı teknik/mühendislik/tasarım rolü"],
      evidence_snippets: evidence,
    };
  }
  if (FINANCE_HR_HEAVY_RE.test(tTitle) && !BUSINESS_DEPT_RE.test(tTitle)) {
    return {
      status: "INELIGIBLE",
      deadline_status,
      extracted_deadline,
      sgk_status: sgk.sgk_status,
      sgk_note: sgk.sgk_note,
      expected_class_at_start,
      manual_review_required: false,
      reasons: ["Finans/muhasebe/denetim/HR ağırlıklı rol (banka işletme/ürün/pazarlama/strateji değil)"],
      evidence_snippets: [params.title],
    };
  }

  // 2. Location check
  const locOk =
    loc.includes("istanbul") ||
    (/(remote|uzaktan)/.test(loc) && /(turkey|turkiye|worldwide|dunya)/.test(loc));
  if (loc && !locOk) {
    return {
      status: "INELIGIBLE",
      deadline_status,
      extracted_deadline,
      sgk_status: sgk.sgk_status,
      sgk_note: sgk.sgk_note,
      expected_class_at_start,
      manual_review_required: false,
      reasons: ["İstanbul / Türkiye-uygun uzaktan lokasyon şartı karşılanmıyor"],
      evidence_snippets: [params.location],
    };
  }

  // 3. Inaccessible description -> NEVER guess eligible; classify UNCERTAIN
  if (!params.descriptionAccessible || rawDesc.length < 40) {
    return {
      status: "UNCERTAIN",
      deadline_status: params.explicitDeadline ? deadline_status : "DEADLINE_UNKNOWN",
      extracted_deadline: params.explicitDeadline ? extracted_deadline : null,
      sgk_status: "MANUAL_VERIFY_SGK",
      sgk_note: sgk.sgk_note,
      expected_class_at_start,
      manual_review_required: true,
      reasons: ["Resmi ilan açıklamasına erişilemedi; manuel doğrulama gerekli"],
      evidence_snippets: ["DESCRIPTION_INACCESSIBLE"],
    };
  }

  // 4. Mandatory vs Preferred CS/Engineering degree
  if (MANDATORY_CS_RE.test(tAll) && !PREFERRED_CS_RE.test(tAll)) {
    const s = snippetAround(rawDesc, /majoring in|computer engineering|computer science|software engineering/i);
    if (s) evidence.push(s);
    return {
      status: "INELIGIBLE",
      deadline_status,
      extracted_deadline,
      sgk_status: sgk.sgk_status,
      sgk_note: sgk.sgk_note,
      expected_class_at_start,
      manual_review_required: false,
      reasons: ["Zorunlu Bilgisayar/Yazılım Mühendisliği bölüm şartı"],
      evidence_snippets: evidence,
    };
  }

  // 5. Graduation / Class level relative to program start date (start date != graduation date!)
  if (hasGraduation2027Conflict(tAll)) {
    const s = snippetAround(rawDesc, /graduat\w*[^.]{0,30}2027|2027[^.]{0,20}mezun|2027 only/i);
    if (s) evidence.push(s);
    return {
      status: "INELIGIBLE",
      deadline_status,
      extracted_deadline,
      sgk_status: sgk.sgk_status,
      sgk_note: sgk.sgk_note,
      expected_class_at_start,
      manual_review_required: false,
      reasons: ["Haziran 2028 hedefiyle çakışan 2027 mezuniyet şartı"],
      evidence_snippets: evidence,
    };
  }

  const seniorOnly = /\b(4th[- ]year|final[- ]year|son sinif)\b/.test(tAll) && !/\b(3rd|3\. sinif|2028)\b/.test(tAll);
  if (seniorOnly && expected_class_at_start < 4) {
    const s = snippetAround(rawDesc, /4th[- ]year|final[- ]year|son s[ıi]n[ıi]f/i);
    if (s) evidence.push(s);
    return {
      status: "INELIGIBLE",
      deadline_status,
      extracted_deadline,
      sgk_status: sgk.sgk_status,
      sgk_note: sgk.sgk_note,
      expected_class_at_start,
      manual_review_required: false,
      reasons: ["Program başlangıcında 4. sınıf/son sınıf şartı (Haziran 2028 hedefiyle uyumsuz)"],
      evidence_snippets: evidence,
    };
  }

  const gradExplicitOk =
    /\b(2028|3rd[- ]year|3\. sinif|penultimate|class of 2028|haziran 2028|june 2028|tum lisans)\b/.test(tAll) ||
    (expected_class_at_start === 4 && /\b(4th[- ]year|son sinif)\b/.test(tAll));

  if (gradExplicitOk && locOk) {
    const s = snippetAround(rawDesc, /2028|3rd|3\. s[ıi]n[ıi]f|4th[- ]year|penultimate/i);
    if (s) evidence.push(s);
    return {
      status: "ELIGIBLE",
      deadline_status,
      extracted_deadline,
      sgk_status: sgk.sgk_status,
      sgk_note: sgk.sgk_note,
      expected_class_at_start,
      manual_review_required: sgk.requires_manual,
      reasons: ["Haziran 2028 / başlangıç dönemi sınıf uyumu ve lokasyon resmi metinde doğrulandı"],
      evidence_snippets: evidence,
    };
  }

  if (BUSINESS_DEPT_RE.test(tAll) && locOk) {
    return {
      status: "LIKELY_ELIGIBLE",
      deadline_status,
      extracted_deadline,
      sgk_status: sgk.sgk_status,
      sgk_note: sgk.sgk_note,
      expected_class_at_start,
      manual_review_required: true,
      reasons: ["Hedef işletme departmanı ve lokasyon uyumlu; mezuniyet yılı metinde açık değil"],
      evidence_snippets: evidence,
    };
  }

  return {
    status: "UNCERTAIN",
    deadline_status,
    extracted_deadline,
    sgk_status: sgk.sgk_status,
    sgk_note: sgk.sgk_note,
    expected_class_at_start,
    manual_review_required: true,
    reasons: reasons.length ? reasons : ["Uygunluk şartları resmi metinde net değil; manuel doğrulama kuyruğunda"],
    evidence_snippets: evidence,
  };
}

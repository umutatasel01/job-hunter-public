// Verified ATS wave configuration (Waves 1-4: 31 core boards + Waves 5A-5E: 50 additional = 81 total).
// Zero paid/external actors. Pure Web-Standard JS (zero node:* imports) for Deno & Node parity.
export const WAVE_1_BOARDS = Object.freeze([
  { company: 'Bigger Games', provider: 'ashby', slug: 'biggergames' },
  { company: 'IdeaSoft', provider: 'ashby', slug: 'ideasoft' },
  { company: 'Codeway', provider: 'ashby', slug: 'codeway' },
  { company: 'Photoroom', provider: 'ashby', slug: 'photoroom' },
  { company: 'Zapier', provider: 'ashby', slug: 'zapier' },
  { company: 'Good Job Games', provider: 'ashby', slug: 'good-job-games' },
]);

const BLOCKED_PAID = new Set(['apify_bebity', 'brightdata', 'wellfound']);
const ALLOWED_JSON_PROVIDERS = new Set(['ashby', 'greenhouse', 'lever', 'smartrecruiters', 'smartrecruiters_tr', 'recruitee', 'workable', 'breezy']);

export const WAVE_2_GREENHOUSE_BOARDS = Object.freeze([
  { company: 'Sezzle', provider: 'greenhouse', slug: 'sezzle' },
  { company: 'Appier', provider: 'greenhouse', slug: 'appier' },
  { company: 'Braze', provider: 'greenhouse', slug: 'braze' },
  { company: 'Coursera (+ Udemy)', provider: 'greenhouse', slug: 'coursera' },
  { company: 'Gram Games', provider: 'greenhouse', slug: 'gramgamescareers' },
  { company: 'Mixpanel', provider: 'greenhouse', slug: 'mixpanel' },
  { company: 'Zynga Türkiye', provider: 'greenhouse', slug: 'zyngacareers' },
  { company: 'Wolt', provider: 'greenhouse', slug: 'wolt' },
]);

export const WAVE_3A_LEVER_BOARDS = Object.freeze([
  { company: 'Midas', provider: 'lever', slug: 'getmidas' },
  { company: 'Trendyol', provider: 'lever', slug: 'trendyol' },
  { company: 'Dream Games', provider: 'lever', slug: 'dreamgames' },
  { company: 'Insider One', provider: 'lever', slug: 'insiderone' },
  { company: 'Spyke Games', provider: 'lever', slug: 'spyke-games' },
  { company: 'Picus Security', provider: 'lever', slug: 'picus' },
  { company: 'Commencis', provider: 'lever', slug: 'commencis' },
]);

export const WAVE_3B_SMARTRECRUITERS_BOARDS = Object.freeze([
  { company: 'WordSmith Advertising', provider: 'smartrecruiters', slug: 'WordSmithAdvertising' },
  { company: 'Bosch Türkiye', provider: 'smartrecruiters_tr', slug: 'BoschGroup' },
  { company: 'Yemeksepeti (Delivery Hero)', provider: 'smartrecruiters_tr', slug: 'DeliveryHero' },
  { company: 'Roland Berger Istanbul', provider: 'smartrecruiters_tr', slug: 'rolandberger' },
  { company: 'AbbVie Türkiye', provider: 'smartrecruiters_tr', slug: 'AbbVie' },
]);

export const WAVE_4_OTHER_BOARDS = Object.freeze([
  { company: 'Obilet', provider: 'recruitee', slug: 'obilet' },
  { company: 'Paraşüt', provider: 'recruitee', slug: 'parasut' },
  { company: 'Wingie Enuygun Group', provider: 'workable', slug: 'wingieenuygun' },
  { company: 'Ace Games', provider: 'workable', slug: 'ace-games' },
  { company: 'Fugo Games', provider: 'breezy', slug: 'fugo-games' },
]);

export const WAVES = Object.freeze({
  wave1: { name: 'Wave 1 (Ashby)', boards: WAVE_1_BOARDS, deployed: true },
  wave2: { name: 'Wave 2 (Greenhouse)', boards: WAVE_2_GREENHOUSE_BOARDS, deployed: false },
  wave3a: { name: 'Wave 3A (Lever)', boards: WAVE_3A_LEVER_BOARDS, deployed: false },
  wave3b: { name: 'Wave 3B (SmartRecruiters)', boards: WAVE_3B_SMARTRECRUITERS_BOARDS, deployed: false },
  wave4: { name: 'Wave 4 (Recruitee/Workable/Breezy)', boards: WAVE_4_OTHER_BOARDS, deployed: false },
});

export const REMAINING_25_WAVES_2_4 = Object.freeze([
  ...WAVE_2_GREENHOUSE_BOARDS,
  ...WAVE_3A_LEVER_BOARDS,
  ...WAVE_3B_SMARTRECRUITERS_BOARDS,
  ...WAVE_4_OTHER_BOARDS,
]);

export const ALL_31_ATS_BOARDS = Object.freeze([
  ...WAVE_1_BOARDS,
  ...REMAINING_25_WAVES_2_4,
]);

export const WAVE_5A_ASHBY_GH_BOARDS = Object.freeze([
  { company: 'Agave Games', provider: 'ashby', slug: 'agavegames' },
  { company: 'Circle Games', provider: 'ashby', slug: 'circlegames' },
  { company: 'fal.ai', provider: 'ashby', slug: 'fal-ai' },
  { company: 'AppNation', provider: 'ashby', slug: 'appnation' },
  { company: 'Flexport', provider: 'greenhouse', slug: 'flexport' },
  { company: 'Medsien', provider: 'greenhouse', slug: 'medsien' },
  { company: 'Cambly', provider: 'ashby', slug: 'cambly' },
  { company: 'Canonical', provider: 'greenhouse', slug: 'canonical' },
  { company: 'Pure Storage (Everpure)', provider: 'greenhouse', slug: 'purestorage' },
  { company: 'Rollic Games (Take-Two)', provider: 'greenhouse', slug: 'taketwo' },
  { company: 'microagi', provider: 'ashby', slug: 'microagi' },
]);

export const WAVE_5B_LEVER_BOARDS = Object.freeze([
  { company: 'Cypher Games', provider: 'lever', slug: 'cypher-games' },
  { company: 'Loop Games', provider: 'lever', slug: 'loopgames' },
  { company: 'Intenseye', provider: 'lever', slug: 'intenseye' },
  { company: 'Dataroid', provider: 'lever', slug: 'dataroid' },
  { company: 'AppSamurai', provider: 'lever', slug: 'appsamurai' },
  { company: 'iyzico', provider: 'lever', slug: 'iyzico' },
  { company: 'Grand Games', provider: 'lever', slug: 'grand' },
  { company: 'Ruby Games (Rovio)', provider: 'lever', slug: 'rovio-2' },
]);

export const WAVE_5C_WORKABLE_BOARDS = Object.freeze([
  { company: 'Vertigo Games', provider: 'workable', slug: 'vertigogames' },
  { company: 'Loom Games', provider: 'workable', slug: 'loomgames' },
  { company: 'Hiroba Games', provider: 'workable', slug: 'hiroba-games' },
  { company: 'FERASET', provider: 'workable', slug: 'feraset' },
  { company: 'Complead (Sanction Scanner)', provider: 'workable', slug: 'complead' },
  { company: 'DataSurgery', provider: 'workable', slug: 'datasurgery-yazilim-ve-danismanlik-1' },
  { company: 'Teltonika', provider: 'workable', slug: 'teltonika' },
  { company: 'Azeus Convene', provider: 'workable', slug: 'azeus-convene' },
  { company: 'Kondukto (Invicti Security)', provider: 'workable', slug: 'invicti-security' },
  { company: 'Hyperlab', provider: 'workable', slug: 'hyperlab' },
]);

export const WAVE_5D_BREEZY_RECRUITEE_BOARDS = Object.freeze([
  { company: 'Pixery', provider: 'breezy', slug: 'pixery' },
  { company: 'Trio Mobil', provider: 'recruitee', slug: 'triomobil' },
  { company: 'SmartMessage', provider: 'breezy', slug: 'smartmessage' },
  { company: 'HotelRunner', provider: 'breezy', slug: 'hotelrunner' },
  { company: 'SOCRadar', provider: 'breezy', slug: 'socradar' },
  { company: 'CyberArrow', provider: 'recruitee', slug: 'cyberarrow' },
  { company: 'Mikro Yazılım', provider: 'recruitee', slug: 'mikroyazilim' },
  { company: 'TikTak', provider: 'breezy', slug: 'tiktak' },
  { company: 'Otelz', provider: 'breezy', slug: 'otelz' },
  { company: 'Zeo Agency', provider: 'breezy', slug: 'zeo-agency' },
  { company: 'Dogma Alares', provider: 'breezy', slug: 'dogma-alares' },
]);

export const WAVE_5E_SR_RSS_XML_BOARDS = Object.freeze([
  { company: 'Brandefense', provider: 'smartrecruiters_tr', slug: 'brandefense' },
  { company: 'Sensgreen', provider: 'smartrecruiters_tr', slug: 'sensgreen' },
  { company: 'OPLOG', provider: 'rss', slug: 'oplog.teamtailor.com/jobs.rss', url: 'https://oplog.teamtailor.com/jobs.rss', careerUrl: 'https://careers.oplog.io/' },
  { company: 'DFDS Türkiye', provider: 'rss', slug: 'dfdsturkey.teamtailor.com/jobs.rss', url: 'https://dfdsturkey.teamtailor.com/jobs.rss', careerUrl: 'https://dfdsturkey.teamtailor.com/' },
  { company: 'team.blue', provider: 'rss', slug: 'teamblue.teamtailor.com/jobs.rss', url: 'https://teamblue.teamtailor.com/jobs.rss', careerUrl: 'https://teamblue.teamtailor.com/' },
  { company: 'Avery Dennison Türkiye', provider: 'smartrecruiters_tr', slug: 'averydennison' },
  { company: 'NAGASE Europa', provider: 'personio_xml', slug: 'nagase-europa-gmbh.jobs.personio.com/xml', url: 'https://nagase-europa-gmbh.jobs.personio.com/xml', careerUrl: 'https://nagase-europa-gmbh.jobs.personio.com/' },
  { company: 'Red Bull Türkiye', provider: 'smartrecruiters_tr', slug: 'redbull' },
  { company: 'Expeditors Türkiye', provider: 'smartrecruiters_tr', slug: 'expeditors' },
  { company: 'Endeavor Türkiye / Global', provider: 'rss', slug: 'careers.endeavor.org/jobs.rss', url: 'https://careers.endeavor.org/jobs.rss', careerUrl: 'https://careers.endeavor.org/' },
]);

export const ALL_81_WAVES = Object.freeze({
  wave1: { sourceId: 'ashby', lockName: 'collector_wave1_ashby', boards: WAVE_1_BOARDS },
  wave2: { sourceId: 'greenhouse', lockName: 'collector_wave2_greenhouse', boards: WAVE_2_GREENHOUSE_BOARDS },
  wave3a: { sourceId: 'lever', lockName: 'collector_wave3a_lever', boards: WAVE_3A_LEVER_BOARDS },
  wave3b: { sourceId: 'smartrecruiters', lockName: 'collector_wave3b_smartrecruiters', boards: WAVE_3B_SMARTRECRUITERS_BOARDS },
  wave4: { sourceId: 'recruitee', lockName: 'collector_wave4_other', boards: WAVE_4_OTHER_BOARDS },
  wave5a: { sourceId: 'greenhouse', lockName: 'collector_wave5a_ashby_gh', boards: WAVE_5A_ASHBY_GH_BOARDS },
  wave5b: { sourceId: 'lever', lockName: 'collector_wave5b_lever', boards: WAVE_5B_LEVER_BOARDS },
  wave5c: { sourceId: 'workable', lockName: 'collector_wave5c_workable', boards: WAVE_5C_WORKABLE_BOARDS },
  wave5d: { sourceId: 'breezy', lockName: 'collector_wave5d_breezy_recruitee', boards: WAVE_5D_BREEZY_RECRUITEE_BOARDS },
  wave5e: { sourceId: 'smartrecruiters', lockName: 'collector_wave5e_sr_rss_xml', boards: WAVE_5E_SR_RSS_XML_BOARDS },
});

export const ALL_81_BOARDS = Object.freeze(
  Object.values(ALL_81_WAVES).flatMap(w => w.boards)
);

export function validateWaveConfig(boards = ALL_31_ATS_BOARDS) {
  const seen = new Set();
  for (const b of boards) {
    if (BLOCKED_PAID.has(b.provider)) {
      throw new Error(`Paid/external actor source "${b.provider}" is disabled by Free-tier safety policy`);
    }
    if (!['rss', 'personio_xml'].includes(b.provider)) {
      if (!ALLOWED_JSON_PROVIDERS.has(b.provider)) {
        throw new Error(`Unsupported ATS provider: ${b.provider}`);
      }
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(b.slug || ''))) {
        throw new Error(`Invalid board slug for ${b.company}`);
      }
    } else if (!b.url || !String(b.url).startsWith('https://')) {
      throw new Error(`Invalid feed URL for ${b.company}`);
    }
    const key = `${b.provider}/${b.slug}`;
    if (seen.has(key)) throw new Error(`Duplicate ATS board key: ${key}`);
    seen.add(key);
  }
  return { valid: true, totalBoards: boards.length, uniqueKeys: seen.size };
}

export function estimateFreeTierMonthlyBudget({ runsPerDay = 1, waveFunctions = 5, avgEligibleWritesPerDay = 5, avgSnapshotKb = 25 } = {}) {
  const edgeInvocationsPerMonth = runsPerDay * waveFunctions * 30;
  const dbGrowthBytesPerMonth = avgEligibleWritesPerDay * 30 * 4096; // ~4 KB/job with content_hash dedup
  const egressBytesPerMonth = runsPerDay * avgSnapshotKb * 1024 * 30;
  return {
    is_estimate: true,
    edge_invocations_per_month: edgeInvocationsPerMonth,
    edge_pct_of_500k_limit: Number(((edgeInvocationsPerMonth / 500_000) * 100).toFixed(4)),
    db_growth_mb_per_month: Number((dbGrowthBytesPerMonth / (1024 * 1024)).toFixed(3)),
    egress_mb_per_month: Number((egressBytesPerMonth / (1024 * 1024)).toFixed(3)),
    egress_pct_of_5gb_limit: Number(((egressBytesPerMonth / (5 * 1024 ** 3)) * 100).toFixed(4)),
    paid_api_calls_per_month: 0,
    estimated_cost_usd: 0,
  };
}

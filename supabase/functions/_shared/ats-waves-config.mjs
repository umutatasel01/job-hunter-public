// Verified 31-source ATS wave configuration (Wave 1 deployed + Waves 2-4 local staging).
// Zero paid/external actors. Mirrors Career Intelligence V2 ats.py SEEDS exactly.
import { assertAllowedProvider, endpoint, WAVE_1_ASHBY_BOARDS } from './ats-boards.mjs';

export const WAVE_1_BOARDS = WAVE_1_ASHBY_BOARDS;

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

export function validateWaveConfig(boards = ALL_31_ATS_BOARDS) {
  const seen = new Set();
  for (const b of boards) {
    assertAllowedProvider(b.provider);
    const key = `${b.provider}/${b.slug}`;
    if (seen.has(key)) throw new Error(`Duplicate ATS board key: ${key}`);
    seen.add(key);
    endpoint(b.provider, b.slug);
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

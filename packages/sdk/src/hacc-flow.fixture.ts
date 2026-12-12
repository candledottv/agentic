/**
 * One body per shape `/v1/flow/*` answers, typed by the SDK and held to hacc's own schemas by
 * `hacc-flow-reference.drift.test.ts`. Between them every nullable field is null once and set once.
 */
import type { HaccFlowCensus, HaccFlowGaining, HaccFlowRecall, HaccFlowShares, HaccFlowToken } from "./hacc"

const EARLY = "FLowEar1y11111111111111111111111111111111111"
const NEVER = "FLowNever11111111111111111111111111111111111"
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"

/** 84 SOL on EARLY, 10 of it one wallet's, and 25 on NEVER, 19 of it one wallet's. */
const broad = {
  broad_sol: 80,
  broad_after_signal_sol: 50,
  broad_before_signal_sol: 24,
  broad_never_flagged_sol: 6,
}
const unknownBroad = {
  broad_sol: null,
  broad_after_signal_sol: null,
  broad_before_signal_sol: null,
  broad_never_flagged_sol: null,
}
const all = {
  tokens: 2,
  flagged_tokens: 1,
  accumulated_sol: 109,
  after_signal_sol: 54,
  before_signal_sol: 30,
  never_flagged_sol: 25,
}
const sharesAll = {
  share_after_signal_all: 54 / 109,
  share_before_signal_all: 30 / 109,
  share_never_flagged_all: 25 / 109,
}
const split: HaccFlowShares = {
  ...all,
  ...broad,
  share_after_signal: 50 / 80,
  share_before_signal: 24 / 80,
  share_never_flagged: 6 / 80,
  ...sharesAll,
  share_top_wallet: 29 / 109,
}
const provisionalSplit: HaccFlowShares = {
  ...all,
  ...unknownBroad,
  share_after_signal: null,
  share_before_signal: null,
  share_never_flagged: null,
  ...sharesAll,
  share_top_wallet: null,
}
const none: HaccFlowShares = {
  tokens: 0,
  flagged_tokens: 0,
  broad_sol: 0,
  broad_after_signal_sol: 0,
  broad_before_signal_sol: 0,
  broad_never_flagged_sol: 0,
  accumulated_sol: 0,
  after_signal_sol: 0,
  before_signal_sol: 0,
  never_flagged_sol: 0,
  share_after_signal: null,
  share_before_signal: null,
  share_never_flagged: null,
  share_after_signal_all: null,
  share_before_signal_all: null,
  share_never_flagged_all: null,
  share_top_wallet: null,
}
const gaining: HaccFlowGaining = {
  tokens: 4_321,
  broad_sol: 90,
  accumulated_sol: 150.5,
  share_top_wallet: 60.5 / 150.5,
}
const provisionalGaining: HaccFlowGaining = { ...gaining, broad_sol: null, share_top_wallet: null }

export const flowCensusDay: HaccFlowCensus = {
  chain: "solana",
  period: "day",
  period_start: "2026-12-11T00:00:00.000Z",
  period_end: "2026-12-12T00:00:00.000Z",
  computed_at: "2026-12-12T01:02:03.000Z",
  provisional: false,
  missing_hours: 1,
  gaining,
  excluded: { pegged: 12, unpriced: 0 },
  totals: { ...all, ...broad },
  rows: [
    {
      rank: 1,
      mint: EARLY,
      symbol: "EARLY",
      name: "Early Token",
      broad_sol: 74,
      top_wallet_sol: 10,
      accumulated_sol: 84,
      inflow_sol: 90,
      kept_sol: 84,
      peak_added_sol: 91.5,
      reserve_start_sol: 100,
      reserve_end_sol: 184,
      lp_net_sol: 0,
      buyers: 1_204,
      age_s: 41 * 86_400,
      venue: "pump-amm",
      in_launch_census: true,
      low_start_runner: false,
      first_signal_at: "2026-12-11T01:27:13.000Z",
      accumulated_after_signal_sol: 54,
      broad_after_signal_sol: 50,
    },
    {
      rank: 2,
      mint: NEVER,
      symbol: null,
      name: null,
      broad_sol: 6,
      top_wallet_sol: 19,
      accumulated_sol: 25,
      inflow_sol: 25,
      kept_sol: 40,
      peak_added_sol: 40,
      reserve_start_sol: 50,
      reserve_end_sol: 90,
      lp_net_sol: 15,
      buyers: 31,
      age_s: null,
      venue: "raydium-cpmm",
      in_launch_census: false,
      low_start_runner: null,
      first_signal_at: null,
      accumulated_after_signal_sol: 0,
      broad_after_signal_sol: 0,
    },
  ],
}

/** The same day before its hours were redone: ranked by accumulated SOL, no broad figure known. */
export const flowCensusProvisional: HaccFlowCensus = {
  ...flowCensusDay,
  provisional: true,
  gaining: provisionalGaining,
  excluded: { pegged: 12, unpriced: 3 },
  totals: { ...all, ...unknownBroad },
  rows: flowCensusDay.rows.map((row) => ({
    ...row,
    broad_sol: null,
    top_wallet_sol: null,
    broad_after_signal_sol: null,
  })),
}

export const flowTokenEarly: HaccFlowToken = {
  chain: "solana",
  mint: EARLY,
  symbol: "EARLY",
  name: "Early Token",
  from: "2026-12-05",
  to: "2026-12-11",
  provisional: false,
  excluded: null,
  launched_at: "2026-11-01T00:00:00.000Z",
  in_launch_census: true,
  low_start_runner: true,
  first_signal_at: "2026-12-11T01:27:13.000Z",
  totals: {
    hours: 2,
    inflow_sol: 90,
    kept_sol: 84,
    peak_added_sol: 91.5,
    broad_sol: 74,
    top_wallet_sol: 10,
    broad_after_signal_sol: 50,
    accumulated_sol: 84,
    accumulated_after_signal_sol: 54,
    lp_net_sol: -2.5,
  },
  hours: [
    {
      hour: "2026-12-11T01:00:00.000Z",
      inflow_sol: 60,
      kept_sol: 60,
      buy_sol: 70,
      sell_sol: 10,
      lp_add_sol: 0,
      lp_remove_sol: 0,
      reserve_open_sol: 100,
      reserve_close_sol: 160,
      reserve_high_sol: 161,
      reserve_low_sol: 100,
      reserve_5m_sol: [105, 110, 115, 120, 125, 130, 135, 140, 145, 150, 155, 160],
      trades: 412,
      buyers: 88,
      sellers: 12,
      pools: 1,
      venue: "pump-amm",
      cap_close_sol: 1_000,
    },
    {
      hour: "2026-12-11T02:00:00.000Z",
      inflow_sol: 30,
      kept_sol: 24,
      buy_sol: 40,
      sell_sol: 10,
      lp_add_sol: 0,
      lp_remove_sol: 2.5,
      reserve_open_sol: 160,
      reserve_close_sol: 184,
      reserve_high_sol: 191.5,
      reserve_low_sol: 158,
      reserve_5m_sol: [162, 164, 166, 168, 170, 172, 174, 176, 178, 180, 182, 184],
      trades: 133,
      buyers: 40,
      sellers: 22,
      pools: 2,
      venue: "pump-amm",
      cap_close_sol: null,
    },
  ],
  census: [
    {
      period: "hour",
      period_start: "2026-12-11T02:00:00.000Z",
      rank: 2,
      broad_sol: 22,
      broad_after_signal_sol: 22,
      accumulated_sol: 24,
      accumulated_after_signal_sol: 24,
      first_signal_at: "2026-12-11T01:27:13.000Z",
    },
    {
      period: "day",
      period_start: "2026-12-08T00:00:00.000Z",
      rank: 7,
      broad_sol: null,
      broad_after_signal_sol: null,
      accumulated_sol: 12,
      accumulated_after_signal_sol: 0,
      first_signal_at: null,
    },
  ],
}

/** One wallet bought all that stayed: no broad SOL, so no place in any census. */
export const flowTokenOneWallet: HaccFlowToken = {
  ...flowTokenEarly,
  totals: flowTokenEarly.totals && {
    ...flowTokenEarly.totals,
    broad_sol: 0,
    top_wallet_sol: 96,
    broad_after_signal_sol: 0,
  },
  census: [],
}

/** Traders sold more than they bought: nothing stayed, so broad SOL is 0 with no one wallet behind it. */
export const flowTokenKeptNothing: HaccFlowToken = {
  ...flowTokenEarly,
  totals: flowTokenEarly.totals && {
    ...flowTokenEarly.totals,
    inflow_sol: -12,
    kept_sol: -14.5,
    broad_sol: 0,
    top_wallet_sol: 10,
    broad_after_signal_sol: 0,
    accumulated_sol: 0,
    accumulated_after_signal_sol: 0,
  },
  census: [],
}

export const flowTokenProvisional: HaccFlowToken = {
  ...flowTokenEarly,
  provisional: true,
  totals: flowTokenEarly.totals && {
    ...flowTokenEarly.totals,
    broad_sol: null,
    top_wallet_sol: null,
    broad_after_signal_sol: null,
  },
}

/** The range has a provisional hour, but the token did not trade in it, so its broad SOL is known; never flagged. */
export const flowTokenProvisionalBroad: HaccFlowToken = {
  ...flowTokenEarly,
  provisional: true,
  first_signal_at: null,
  totals: flowTokenEarly.totals && {
    ...flowTokenEarly.totals,
    broad_after_signal_sol: 0,
    accumulated_after_signal_sol: 0,
  },
}

export const flowTokenPegged: HaccFlowToken = {
  chain: "solana",
  mint: USDC,
  symbol: null,
  name: null,
  from: "2026-12-11",
  to: "2026-12-11",
  provisional: false,
  excluded: "stable",
  launched_at: null,
  in_launch_census: false,
  low_start_runner: null,
  first_signal_at: null,
  totals: null,
  hours: [],
  census: [],
}

export const flowRecallWeek: HaccFlowRecall = {
  chain: "solana",
  from: "2026-12-05",
  to: "2026-12-11",
  provisional: false,
  overall: { days: 2, gaining, ...split },
  by_age: [
    { age: "under_1d", ...none },
    { age: "1d_7d", ...none },
    { age: "7d_30d", ...none },
    { age: "over_30d", ...split },
    { age: "unknown", ...none },
  ],
  by_venue: [
    { venue: "pump-amm", ...split },
    { venue: "raydium-cpmm", ...none },
  ],
  days: [
    {
      day: "2026-12-10",
      computed_at: "2026-12-11T01:02:03.000Z",
      provisional: false,
      missing_hours: 2,
      gaining,
      ...none,
    },
    {
      day: "2026-12-11",
      computed_at: "2026-12-12T01:02:03.000Z",
      provisional: false,
      missing_hours: 0,
      gaining,
      ...split,
    },
  ],
}

/** One day of the range still waits to be redone, so nothing pooled over it has a broad figure. */
export const flowRecallProvisional: HaccFlowRecall = {
  ...flowRecallWeek,
  provisional: true,
  overall: { days: 2, gaining: provisionalGaining, ...provisionalSplit },
  by_age: [{ age: "over_30d", ...provisionalSplit }],
  by_venue: [{ venue: "pump-amm", ...provisionalSplit }],
  days: [
    {
      day: "2026-12-10",
      computed_at: "2026-12-11T01:02:03.000Z",
      provisional: true,
      missing_hours: 0,
      gaining: provisionalGaining,
      ...provisionalSplit,
    },
    ...flowRecallWeek.days.slice(1),
  ],
}

/** A range whose written days hold no SOL: every share is null. */
export const flowRecallEmpty: HaccFlowRecall = {
  ...flowRecallWeek,
  overall: { days: 1, gaining, ...none },
  by_venue: [],
  days: [],
}

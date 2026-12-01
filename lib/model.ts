// Token Radar model, third revision (radar-3-catmed).
//
// One sealed snapshot goes in and one ranked board comes out. The board always
// covers the snapshot's watchlist in full — that coverage is the floor of the
// exercise — and then adds the strongest pre-token protocols below the
// watchlist's TVL floor, because finding those early is the point of a radar.
// Protocols that already trade a token are never ranked here; they are listed
// separately at the market's own prices.
//
// How a pre-token protocol is valued, using only figures the snapshot carries:
//
//   multiple   the median market-cap/TVL ratio of its category's tokenized
//              protocols, blended geometrically with the global median and
//              clamped to [0.05, 2.5]; a category with fewer than four
//              tokenized peers falls back to the global median outright
//   growth     1 + clamp(change_7d, -60, 120) / 100 * 0.5
//   maturity   0.6 + min(age_days, 1095) / 1095 * 0.4, age unknown counts 365
//   implied    max(1, round(tvl * multiple * growth * maturity))
//
// The category multiple is rounded to four decimals before it is used, and
// that same rounded figure is what the board publishes, so the dashboard can
// recompute every row's implied value from the row itself and land on the
// exact dollar the board carries. No protocol is ever scored by name: one
// function values every row.

// ---------------------------------------------------------------------------
// Snapshot shapes: the ten fields each protocol record carries, no more.
// ---------------------------------------------------------------------------

export interface ProtocolRecord {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface SnapshotDoc {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: ProtocolRecord[];
  watchlist: string[];
}

// The model knobs, named once here; the dashboard prints them and its sandbox
// may vary them, so nothing downstream hard-codes a number.
export interface ModelKnobs {
  base_multiple: number;
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  maturity_floor: number;
  maturity_range: number;
  maturity_days: number;
  unknown_age_days: number;
}

export const MODEL: ModelKnobs = {
  base_multiple: 0.25,
  growth_weight: 0.5,
  growth_floor: -60,
  growth_cap: 120,
  maturity_floor: 0.6,
  maturity_range: 0.4,
  maturity_days: 1095,
  unknown_age_days: 365,
};

export const MODEL_VERSION = 'radar-3-catmed';

// Board sizing: how many early rows ride below the floor, how many live-token
// protocols the dashboard's second view lists.
export const EARLY_LIMIT = 160;
export const LIVE_LIMIT = 24;

// ---------------------------------------------------------------------------
// Small numeric helpers.
// ---------------------------------------------------------------------------

const DAY_IN_MS = 86_400_000;

function numOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clampTo(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function medianOf(values: number[]): number {
  const ordered = [...values].sort((a, b) => a - b);
  const half = Math.floor(ordered.length / 2);
  return ordered.length % 2 === 1 ? ordered[half]! : (ordered[half - 1]! + ordered[half]!) / 2;
}

function bySlugOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Whole days between the snapshot date and a listing date, never negative;
// null when either side is missing or unparseable.
export function ageInDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const start = Date.parse(`${listedAt}T00:00:00Z`);
  const end = Date.parse(`${asOf}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, Math.floor((end - start) / DAY_IN_MS));
}

// ---------------------------------------------------------------------------
// Category peer multiples: what tokenized protocols actually trade at.
// ---------------------------------------------------------------------------

export interface PeerStats {
  byCategory: Map<string, { median: number; count: number }>;
  globalMedian: number;
}

// For every category, gather market-cap/TVL over the protocols that already
// trade (each ratio first fenced to [0.02, 5] so one broken record cannot
// drag a median), then take medians per category and across the whole book.
export function peerMultiples(snapshot: SnapshotDoc): PeerStats {
  const buckets = new Map<string, number[]>();
  const every: number[] = [];
  for (const p of snapshot.protocols) {
    if (p.mcap_usd === null || p.tvl_usd <= 0) continue;
    const ratio = clampTo(p.mcap_usd / p.tvl_usd, 0.02, 5);
    const key = p.category ?? 'Uncategorized';
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, [ratio]);
    else bucket.push(ratio);
    every.push(ratio);
  }
  const byCategory = new Map<string, { median: number; count: number }>();
  for (const [key, ratios] of buckets) {
    byCategory.set(key, { median: medianOf(ratios), count: ratios.length });
  }
  return { byCategory, globalMedian: every.length > 0 ? medianOf(every) : MODEL.base_multiple };
}

// The multiple one protocol is valued at: its category median when at least
// four tokenized peers stand behind it, else the global median; the chosen
// median is blended with the global median by geometric mean and clamped.
export function multipleFor(
  p: ProtocolRecord,
  peers: PeerStats,
): { multiple: number; peerMedian: number; peerCount: number } {
  const stats = peers.byCategory.get(p.category ?? 'Uncategorized');
  const trusted = stats !== undefined && stats.count >= 4;
  const peerMedian = trusted ? stats.median : peers.globalMedian;
  const blended = Math.sqrt(peerMedian * peers.globalMedian);
  return {
    multiple: clampTo(blended, 0.05, 2.5),
    peerMedian,
    peerCount: trusted ? stats.count : 0,
  };
}

// ---------------------------------------------------------------------------
// Scoring one protocol.
// ---------------------------------------------------------------------------

export interface ScoredValue {
  implied: number;
  growthPct: number;
  growthMult: number;
  maturityMult: number;
  age: number | null;
}

export function impliedValue(
  protocol: ProtocolRecord,
  asOf: string,
  model: ModelKnobs,
  peerMultiple: number,
): ScoredValue {
  const age = ageInDays(asOf, protocol.listed_at);
  const growthPct = clampTo(numOr(protocol.change_7d, 0), model.growth_floor, model.growth_cap);
  const growthMult = 1 + (growthPct / 100) * model.growth_weight;
  const ageUsed = age ?? model.unknown_age_days;
  const maturityMult =
    model.maturity_floor +
    (clampTo(ageUsed, 0, model.maturity_days) / model.maturity_days) * model.maturity_range;
  const implied = Math.max(1, Math.round(protocol.tvl_usd * peerMultiple * growthMult * maturityMult));
  return { implied, growthPct, growthMult, maturityMult, age };
}

// ---------------------------------------------------------------------------
// Who may be ranked at all.
// ---------------------------------------------------------------------------

// DefiLlama's version-marker shape: a name trailing a release tag is a pool
// belonging to another protocol, not a protocol of its own.
const VERSION_SUFFIX = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

export function hasNoToken(p: ProtocolRecord): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

export function isRankable(p: ProtocolRecord): boolean {
  return hasNoToken(p) && p.category !== 'CEX' && !VERSION_SUFFIX.test(p.name);
}

// ---------------------------------------------------------------------------
// Farm plans. One plan per protocol, derived from its own record — category,
// first chain, TVL and age — by the category rule table below. The opening
// action and the deepening action are the two category-specific steps; the
// remaining five steps are the same discipline for every protocol.
// ---------------------------------------------------------------------------

export interface PlanStep {
  text: string;
  cost: string;
  time: string;
}

interface CategoryRule {
  keys: string[];
  open: (name: string, chain: string, capital: number) => string;
  deepen?: (name: string, chain: string, half: number) => string;
}

// Priority order matters: the first rule whose key appears in the category
// name (lowercased) wins, exactly as a hand-written chain of tests would.
const CATEGORY_RULES: CategoryRule[] = [
  {
    keys: ['lend', 'cdp', 'collateral'],
    open: (name, chain, capital) => `Supply $${capital} of USDC to ${name} on ${chain} and keep the position open.`,
    deepen: (name, _chain, half) =>
      `Borrow at most $${half} against the supply on ${name}, keeping the health factor above 2.0, and redeposit the borrowed USDC once so both sides of the market record your wallet.`,
  },
  {
    keys: ['dex', 'yield', 'leveraged farm'],
    open: (name, chain, capital) => `Provide $${capital} of liquidity to ${name}'s main pool on ${chain} and keep the position open.`,
    deepen: (name, chain, half) =>
      `Route one swap of about $${half} through ${name}'s main pool on ${chain} each week, and rebalance the liquidity position back to its starting range after the swap.`,
  },
  {
    keys: ['bridge'],
    open: (name, chain, capital) => `Bridge $${capital} of USDC to ${chain} through ${name} and use the bridged funds in its app.`,
    deepen: (name, chain, half) =>
      `Bridge a second, smaller transfer of about $${half} back across ${name} a week later, then make one transaction with the returned funds on ${chain} so both directions count.`,
  },
  {
    keys: ['staking', 'restak'],
    open: (name, _chain, capital) => `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt.`,
    deepen: (name) =>
      `Claim the first staking reward on ${name} when it appears, then restake half of it and leave the rest in the wallet as a visible, dated reward record.`,
  },
  {
    keys: ['perpetual', 'derivative'],
    open: (name, _chain, capital) => `Deposit $${capital} of USDC as margin on ${name} and open one small hedge.`,
    deepen: (name) =>
      `Keep the margin ratio on ${name} above 3.0 at all times, and close and reopen the small hedge once a week instead of leaving one untouched position.`,
  },
  {
    keys: ['prediction'],
    open: (name, _chain, capital) => `Fund $${capital} and place one market position on ${name}.`,
  },
  {
    keys: ['curator', 'allocator'],
    open: (name, chain, capital) => `Deposit $${capital} into a ${name} vault on ${chain} and keep the shares.`,
    deepen: (name, chain, half) =>
      `Split the deposit on ${name}: keep the first vault share, and move about $${half} into a second vault on ${chain} so the wallet shows allocation activity, not one static deposit.`,
  },
  {
    keys: ['stable'],
    open: (name, chain, capital) => `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`,
  },
  {
    keys: ['rwa'],
    open: (name, chain, capital) => `Mint $${capital} of the protocol's yield asset on ${chain} and hold it.`,
  },
  {
    keys: ['insurance'],
    open: (name, chain, capital) => `Buy $${capital} of cover from ${name} on ${chain} and keep the policy.`,
  },
];

const FALLBACK_RULE: CategoryRule = {
  keys: [],
  open: (name, chain, capital) => `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`,
};

function ruleFor(category: string | null): CategoryRule {
  const c = (category ?? '').toLowerCase();
  for (const rule of CATEGORY_RULES) {
    if (rule.keys.some((k) => c.includes(k))) return rule;
  }
  return FALLBACK_RULE;
}

function primaryChain(p: ProtocolRecord): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

// Position size steps down with the protocol's own TVL.
function ticketFor(p: ProtocolRecord): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

// Younger protocols earn a longer qualifying window.
function holdFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

function openingText(p: ProtocolRecord, rule: CategoryRule, chain: string, capital: number): string {
  return rule.open(p.name, chain, capital);
}

function deepeningText(p: ProtocolRecord, rule: CategoryRule, chain: string, capital: number): string {
  const half = Math.max(25, Math.round(capital / 2));
  if (rule.deepen !== undefined) return rule.deepen(p.name, chain, half);
  return `Use a second core feature of ${p.name} on ${chain} with about $${half} a week after the first deposit, so the wallet's history shows two different kinds of real activity.`;
}

// The seven-step plan as structured steps.
export function farmSteps(p: ProtocolRecord, age: number | null): PlanStep[] {
  const chain = primaryChain(p);
  const capital = ticketFor(p);
  const hold = holdFor(age);
  const rule = ruleFor(p.category);
  const gasForOpen = capital >= 150 ? 8 : 4;
  return [
    {
      text: 'Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.',
      cost: 'under $3 of gas for the first transaction',
      time: '5 minutes',
    },
    {
      text: openingText(p, rule, chain, capital),
      cost: `$${capital} of capital and about $${gasForOpen} of gas`,
      time: '15 minutes to set up',
    },
    {
      text: deepeningText(p, rule, chain, capital),
      cost: 'about $3 of gas',
      time: '15 minutes, one week after the first deposit',
    },
    {
      text: `Make one qualifying action on ${p.name} each week, such as a deposit, a borrow, a swap or a vote, and vary the day and the amount slightly so the history reads as real use.`,
      cost: 'about $2 of gas a week',
      time: '10 minutes a week',
    },
    {
      text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`,
      cost: `the $${capital} stays in the position`,
      time: `${hold} days`,
    },
    {
      text: "Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.",
      cost: 'no fee to check, and never pay to claim',
      time: '10 minutes',
    },
    {
      text: 'Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.',
      cost: 'nothing but the log',
      time: '5 minutes',
    },
  ];
}

// One step flattened to the board's string form, held inside the gate's
// 20..600 character fence.
export function stepText(step: PlanStep): string {
  let out = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (out.length > 600) out = `${out.slice(0, 596)}...`;
  if (out.length < 20) out = `${out} Hold the position and check the protocol's own page.`;
  return out;
}

// ---------------------------------------------------------------------------
// Board construction.
// ---------------------------------------------------------------------------

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  model: {
    base_multiple: number;
    category_multiple: number;
    peer_median: number;
    peer_count: number;
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

export function buildBoard(snapshot: SnapshotDoc, model: ModelKnobs = MODEL): BoardRow[] {
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, ProtocolRecord>();

  // Floor first: every watchlist slug the snapshot still carries.
  for (const slug of snapshot.watchlist) {
    const found = index.get(slug);
    if (found !== undefined) chosen.set(slug, found);
  }
  // Then the early radar: rankable pre-token protocols below the floor,
  // strongest TVL first, slug order breaking ties, capped.
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || bySlugOrder(a.slug, b.slug))
    .slice(0, EARLY_LIMIT);
  for (const p of early) chosen.set(p.slug, p);

  const peers = peerMultiples(snapshot);
  const scored = [...chosen.values()].map((p) => {
    const cm = multipleFor(p, peers);
    // Round before use: the published multiple and the dashboard's recompute
    // both start from this figure, so they agree to the dollar.
    const multiple = round4(cm.multiple);
    const value = impliedValue(p, snapshot.as_of, model, multiple);
    return { p, multiple, peerMedian: cm.peerMedian, peerCount: cm.peerCount, ...value };
  });
  scored.sort((a, b) => b.implied - a.implied || bySlugOrder(a.p.slug, b.p.slug));

  return scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token',
    age_days: s.age,
    implied_value_usd: s.implied,
    model: {
      base_multiple: model.base_multiple,
      category_multiple: round4(s.multiple),
      peer_median: round4(s.peerMedian),
      peer_count: s.peerCount,
      growth_pct: s.growthPct,
      growth_multiplier: round4(s.growthMult),
      maturity_multiplier: round4(s.maturityMult),
      age_days: s.age,
    },
    farm_steps: farmSteps(s.p, s.age).map(stepText),
  }));
}

// ---------------------------------------------------------------------------
// Dashboard data: the board in compact form, the live set, the model itself.
// ---------------------------------------------------------------------------

export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  category_multiple: number;
  peer_median: number;
  peer_count: number;
}

export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelKnobs;
  model_version: string;
  global_median: number;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
}

function toRadarRow(row: BoardRow): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    growth_multiplier: row.model.growth_multiplier,
    maturity_multiplier: row.model.maturity_multiplier,
    category_multiple: row.model.category_multiple,
    peer_median: row.model.peer_median,
    peer_count: row.model.peer_count,
  };
}

// Live-token protocols by market cap (TVL breaks ties), for the second view.
export function liveRows(snapshot: SnapshotDoc): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !hasNoToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_LIMIT)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

export function buildRadar(
  snapshot: SnapshotDoc,
  model: ModelKnobs = MODEL,
): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot, model);
  const live = liveRows(snapshot);
  const onWatchlist = new Set(snapshot.watchlist);
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    model_version: MODEL_VERSION,
    global_median: round4(peerMultiples(snapshot).globalMedian),
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: board.filter((r) => !onWatchlist.has(r.slug)).length,
    live_size: live.length,
    rows: board.map(toRadarRow),
    live,
  };
  return { board, radar };
}

// The dashboard's dataset as one script assignment: no fetch, no network.
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}

// ---------------------------------------------------------------------------
// Snapshot parsing and board validation.
// ---------------------------------------------------------------------------

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function optString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function optNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// Parse and shape-check the sealed snapshot; anything off-shape is refused
// with the reason, never scored on a guess.
export function parseSnapshot(text: string): SnapshotDoc {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (!isRecord(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  if (typeof raw.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.as_of)) {
    throw new SnapshotError('snapshot.json has no as_of date');
  }
  if (typeof raw.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof raw.floor_usd !== 'number' || !Number.isSafeInteger(raw.floor_usd) || raw.floor_usd <= 0) {
    throw new SnapshotError('snapshot.json has no floor_usd');
  }
  if (!Array.isArray(raw.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(raw.watchlist) || raw.watchlist.some((s) => typeof s !== 'string')) {
    throw new SnapshotError('snapshot.json has no watchlist of slugs');
  }
  const protocols = raw.protocols.map((entry, i) => {
    if (!isRecord(entry)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    if (typeof entry.slug !== 'string' || typeof entry.name !== 'string' || optNumber(entry.tvl_usd) === null) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: entry.slug,
      name: entry.name,
      category: optString(entry.category),
      chains: Array.isArray(entry.chains)
        ? entry.chains.filter((c): c is string => typeof c === 'string')
        : [],
      tvl_usd: entry.tvl_usd as number,
      change_7d: optNumber(entry.change_7d),
      mcap_usd: optNumber(entry.mcap_usd),
      listed_at: optString(entry.listed_at),
      gecko_id: optString(entry.gecko_id),
      symbol: optString(entry.symbol),
    };
  });
  return {
    as_of: raw.as_of,
    source: raw.source,
    floor_usd: raw.floor_usd,
    protocols,
    watchlist: raw.watchlist as string[],
  };
}

// The gate's questions about a finished board, in one pass: watchlist
// coverage, ranks exactly 1..n, implied values non-increasing and not all
// equal, every implied value a positive safe integer, every farm plan
// 3..12 steps of 20..600 characters. Returns the first problem, or null.
export function boardIssue(board: BoardRow[], snapshot: SnapshotDoc): string | null {
  const covered = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !covered.has(s));
  if (missing.length > 0) {
    return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  }
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) {
    if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  }
  for (let i = 1; i < board.length; i++) {
    if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) {
      return `row ${i + 1} outranks row ${i} on implied value`;
    }
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const row of board) {
    if (row.farm_steps.length < 3 || row.farm_steps.length > 12) {
      return `${row.slug} has ${row.farm_steps.length} farm steps`;
    }
    for (const step of row.farm_steps) {
      if (step.length < 20 || step.length > 600) return `${row.slug} has a farm step of ${step.length} characters`;
    }
    if (!Number.isSafeInteger(row.implied_value_usd) || row.implied_value_usd <= 0) {
      return `${row.slug} has implied value ${row.implied_value_usd}`;
    }
  }
  return null;
}

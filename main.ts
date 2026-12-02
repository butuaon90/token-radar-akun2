// Token Launch Radar — Akun 2 (dreamwv). Node 22, stdlib only, no network.
//
// The model is a transparent composite, computed from the sealed snapshot alone:
// every protocol's implied value is TVL x a peer multiple x a momentum factor x an
// age factor, and every input is shown as its own column so a reader can audit it.
//
//   peer multiple  median mcap/TVL of the token-bearing peers in the same category,
//                  shrunk toward the global median (prior weight 8) and clamped.
//   momentum       1 + 0.4 x clamp(change_7d, -50, +100) / 100; 1.00 when unreported.
//   age factor     0.70 + 0.30 x min(age_days, 1095) / 1095; 0.85 when listed_at is missing.
//   token odds     the share of same-category peers that record a token, shrunk toward
//                  the global token-record rate with a prior of 12 peers (empirical Bayes).
//   verdict        FARM / WAIT / SKIP from expected value (odds x implied) against the
//                  estimated farm cost; thresholds are stated in the dashboard.
//
// The value terms are tested twice, held out, at run time: once splitting the
// token-bearing peers by category (even/odd categories) and once splitting them by
// listing date (older/newer half). Each test fits the peer multiples on one half and
// predicts the other half's market caps; the dashboard shows both error figures.
// Nothing here names a protocol specially: the same functions score every row.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;
const DAY_MS = 86_400_000;
const MODEL_VERSION = 'radar-2-composite';
const EARLY_ROWS = 180;
const LIVE_ROWS = 24;

// --- verdict thresholds on expected value (odds x implied; odds already inside EV) ---
const FARM_MIN_EV = 10_000_000;
const FARM_MAX_COST = 60;
const WAIT_MIN_EV = 2_000_000;

// --- model constants ---
const PRIOR_PEERS = 8; // shrinkage weight for the peer multiple, in peers
const PRIOR_ODDS = 12; // shrinkage weight for token odds, in peers
const MULT_MIN = 0.02;
const MULT_MAX = 2.5;
const MOMENTUM_WEIGHT = 0.4;
const GROWTH_FLOOR = -50;
const GROWTH_CAP = 100;
const AGE_FLOOR = 0.7;
const AGE_RANGE = 0.3;
const AGE_DAYS = 1095;
const UNKNOWN_AGE_FACTOR = 0.85;

// --- planning gas figures in USD per transaction, by chain (estimates, stated as such) ---
const GAS: Record<string, number> = {
  Ethereum: 6.0, Arbitrum: 0.3, Optimism: 0.25, Base: 0.1, Solana: 0.05,
  Binance: 0.2, 'BNB Chain': 0.2, Avalanche: 0.3, Polygon: 0.05, 'Hyperliquid L1': 0.1,
  Gnosis: 0.05, Fantom: 0.1, Linea: 0.1, zkSync: 0.1, Scroll: 0.1, Blast: 0.1, Mode: 0.05,
};

interface SnapProto {
  slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; gecko_id: string | null; symbol: string | null;
}
interface Snapshot { as_of: string; source: string; floor_usd: number; protocols: SnapProto[]; watchlist: string[]; }

interface BoardRow {
  rank: number; slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; mcap_usd: number | null; listed_at: string | null;
  gecko_id: string | null; symbol: string | null; token_status: 'pre-token';
  age_days: number | null; implied_value_usd: number;
  model: {
    peer_multiple: number; peer_n: number; momentum: number; growth_pct: number | null;
    age_factor: number; age_days: number | null;
  };
  odds: { pct: number; peers: number; with_token: number };
  verdict: 'FARM' | 'WAIT' | 'SKIP';
  est_cost_usd: number; capital_usd: number; hold_days: number;
  expected_value_usd: number;
  flags: string[];
  farm_steps: string[];
}

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
function clamp(x: number, lo: number, hi: number): number { return Math.min(hi, Math.max(lo, x)); }
function round4(n: number): number { return Math.round(n * 1e4) / 1e4; }

function parseSnapshot(text: string): Snapshot {
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('snapshot is not an object');
  const protocols = (raw.protocols as Record<string, unknown>[]).map((p) => ({
    slug: p.slug as string, name: p.name as string,
    category: typeof p.category === 'string' ? p.category : null,
    chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
    tvl_usd: p.tvl_usd as number,
    change_7d: typeof p.change_7d === 'number' ? p.change_7d : null,
    mcap_usd: typeof p.mcap_usd === 'number' ? p.mcap_usd : null,
    listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
    gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
    symbol: typeof p.symbol === 'string' ? p.symbol : null,
  }));
  return {
    as_of: raw.as_of as string, source: raw.source as string, floor_usd: raw.floor_usd as number,
    protocols, watchlist: raw.watchlist as string[],
  };
}

function hasToken(p: SnapProto): boolean {
  return p.mcap_usd !== null || p.gecko_id !== null || p.symbol !== null;
}
function isPreToken(p: SnapProto): boolean { return !hasToken(p); }

const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCLUDED_CATS = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);

/** Rankable like the watchlist rule, minus the floor: no wrapped/staked/bridged product, no CEX, no versioned pool. */
function isRankable(p: SnapProto): boolean {
  return isPreToken(p) && !EXCLUDED_CATS.has(p.category ?? '') && !VERSIONED.test(p.name) && !WRAPPED_WORD.test(p.name);
}

function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Peer multiple for a category from a given peer set: shrunk median mcap/TVL, clamped.
 *  Peers with no positive recorded cap are skipped: a zero cap means "cap unrecorded",
 *  not "worth nothing". */
function peerMultiple(category: string | null, peers: SnapProto[], globalMed: number): { mult: number; n: number } {
  const ratios = peers
    .filter((p) => p.category === category && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0)
    .map((p) => p.mcap_usd! / p.tvl_usd);
  if (ratios.length === 0) return { mult: globalMed, n: 0 };
  const med = median(ratios);
  const mult = (ratios.length * med + PRIOR_PEERS * globalMed) / (ratios.length + PRIOR_PEERS);
  return { mult: clamp(mult, MULT_MIN, MULT_MAX), n: ratios.length };
}

/** Token odds for a category from a given peer set: shrunk peer token-record rate. */
function tokenOdds(category: string | null, peers: SnapProto[], globalRate: number): { pct: number; n: number; k: number } {
  const cat = peers.filter((p) => p.category === category);
  const k = cat.filter(hasToken).length;
  const pct = (k + PRIOR_ODDS * globalRate) / (cat.length + PRIOR_ODDS);
  return { pct, n: cat.length, k };
}

interface HoldoutResult { n: number; median_abs_log10_err: number; within_3x: number; }

/** Fit multiples on `fit` peers, predict mcap for `test` peers, report the error. */
function holdoutError(fit: SnapProto[], test: SnapProto[], globalMed: number): HoldoutResult {
  const errs: number[] = [];
  for (const p of test) {
    if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) continue;
    const { mult } = peerMultiple(p.category, fit, globalMed);
    const pred = p.tvl_usd * mult;
    errs.push(Math.abs(Math.log10(pred / p.mcap_usd)));
  }
  errs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const med = errs.length === 0 ? 0 : errs[errs.length >> 1]!;
  const within = errs.length === 0 ? 0 : errs.filter((e) => e <= Math.log10(3)).length / errs.length;
  return { n: errs.length, median_abs_log10_err: round4(med), within_3x: round4(within) };
}

function capitalFor(p: SnapProto): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}
function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}
function gasFor(p: SnapProto): number {
  const c = p.chains[0];
  return c !== undefined && GAS[c] !== undefined ? GAS[c]! : 0.5;
}

function actionFor(p: SnapProto, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${name} on ${chain} as a lender and leave the supply open.`;
  if (c.includes('dex')) return `Provide $${capital} of liquidity to the main ${name} pool on ${chain} and keep the LP position open.`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC into ${chain} through ${name}, then use the bridged funds inside the destination app.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} of the chain staking asset through ${name} on ${chain} and keep the receipt token.`;
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('options')) return `Deposit $${capital} of USDC as margin on ${name} (${chain}) and open one small hedged position.`;
  if (c.includes('prediction')) return `Fund ${name} on ${chain} with $${capital} and take one position in an open market.`;
  if (c.includes('yield') || c.includes('aggregator') || c.includes('curator') || c.includes('allocator')) return `Deposit $${capital} into a ${name} vault on ${chain} and hold the vault shares.`;
  if (c.includes('stable')) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain} and hold it.`;
  if (c.includes('rwa')) return `Mint $${capital} of the yield-bearing asset ${name} offers on ${chain} and hold it.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy active.`;
  if (c.includes('farm') || c.includes('leveraged')) return `Deposit $${capital} into ${name}'s main farm on ${chain} at low leverage and keep the position open.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

function farmSteps(p: SnapProto, age: number | null, gas: number): { text: string; cost: string; time: string }[] {
  const chain = p.chains[0] ?? 'its main chain';
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const others = p.chains.length > 1 ? ` The protocol also counts TVL on ${p.chains.slice(1, 3).join(', ')}; start on ${chain} only.` : '';
  return [
    { text: `Set up a fresh wallet holding only the funds you plan to farm, and store its seed phrase offline, never in a screenshot or chat.${others}`, cost: `about $${gas.toFixed(2)} of gas to fund it`, time: '5 minutes' },
    { text: actionFor(p, capital, chain), cost: `$${capital} of capital plus about $${(gas * 2).toFixed(2)} of gas`, time: '15 minutes to set up' },
    { text: `Repeat one qualifying action each week — a deposit, a swap, a borrow or a vote — so the wallet shows steady use rather than one burst.`, cost: `about $${gas.toFixed(2)} of gas a week`, time: '10 minutes a week' },
    { text: `Hold the position for at least ${hold} days so the activity spans more than one snapshot window, and check the protocol's own points page weekly.`, cost: `the $${capital} stays in the position`, time: `${hold} days` },
    { text: `Before withdrawing, confirm any claim only through the link the protocol itself publishes; never pay anyone to claim for you, and unwind in two smaller withdrawals.`, cost: `about $${(gas * 2).toFixed(2)} of gas to unwind`, time: '10 minutes' },
    { text: `Log the wallet, the dates and every transaction hash in a farm log, so the position can be repeated or audited later.`, cost: 'nothing but the log', time: '5 minutes' },
  ];
}

function stepText(s: { text: string; cost: string; time: string }): string {
  let out = `${s.text} Cost: ${s.cost}. Time: ${s.time}.`;
  if (out.length > 600) out = `${out.slice(0, 596)}...`;
  if (out.length < 20) out = `${out} Keep the position open and re-check the protocol's own page.`;
  return out;
}

function buildBoard(snapshot: Snapshot): { board: BoardRow[]; validation: Record<string, HoldoutResult>; globalMed: number; globalRate: number; peerNote: string } {
  const mcapPeers = snapshot.protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);
  const globalMed = clamp(median(mcapPeers.map((p) => p.mcap_usd! / p.tvl_usd)), MULT_MIN, MULT_MAX);
  const globalRate = snapshot.protocols.filter(hasToken).length / snapshot.protocols.length;

  // Held-out test A: split token-bearing peers by category parity (alphabetical).
  const cats = [...new Set(mcapPeers.map((p) => p.category ?? ''))].sort();
  const foldA = mcapPeers.filter((p) => cats.indexOf(p.category ?? '') % 2 === 0);
  const foldB = mcapPeers.filter((p) => cats.indexOf(p.category ?? '') % 2 === 1);
  const testA1 = holdoutError(foldA, foldB, globalMed);
  const testA2 = holdoutError(foldB, foldA, globalMed);
  // Held-out test B: split by listing date at the median listed_at.
  const dated = mcapPeers.filter((p) => p.listed_at !== null).sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : 1));
  const mid = dated[Math.floor(dated.length / 2)]!.listed_at!;
  const older = dated.filter((p) => p.listed_at! <= mid);
  const newer = dated.filter((p) => p.listed_at! > mid);
  const testB1 = holdoutError(older, newer, globalMed);
  const testB2 = holdoutError(newer, older, globalMed);
  const validation = { A_fit_even_predict_odd: testA1, A_fit_odd_predict_even: testA2, B_fit_older_predict_newer: testB1, B_fit_newer_predict_older: testB2 };

  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapProto>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);

  const scored = [...chosen.values()].map((p) => {
    const age = ageDays(snapshot.as_of, p.listed_at);
    const { mult, n } = peerMultiple(p.category, snapshot.protocols, globalMed);
    const growthPct = p.change_7d === null ? null : clamp(p.change_7d, GROWTH_FLOOR, GROWTH_CAP);
    const momentum = growthPct === null ? 1 : 1 + (MOMENTUM_WEIGHT * growthPct) / 100;
    const ageFactor = age === null ? UNKNOWN_AGE_FACTOR : AGE_FLOOR + (Math.min(age, AGE_DAYS) / AGE_DAYS) * AGE_RANGE;
    const implied = Math.max(1, Math.round(p.tvl_usd * mult * momentum * ageFactor));
    const odds = tokenOdds(p.category, snapshot.protocols, globalRate);
    const gas = gasFor(p);
    const capital = capitalFor(p);
    const hold = holdDaysFor(age);
    const estCost = Math.round((gas * 8 + (p.category?.toLowerCase().includes('bridge') ? 4 : 0)) * 100) / 100;
    const expected = Math.round(odds.pct * implied);
    let verdict: BoardRow['verdict'] = 'SKIP';
    if (expected >= FARM_MIN_EV && estCost <= FARM_MAX_COST) verdict = 'FARM';
    else if (expected >= WAIT_MIN_EV) verdict = 'WAIT';
    const flags: string[] = [];
    if (p.change_7d === null) flags.push('GROWTH_MISSING');
    if (p.listed_at === null) flags.push('AGE_MISSING');
    if (p.change_7d !== null && Math.abs(p.change_7d) > 200) flags.push('EXTREME_MOVE');
    if (n < 3) flags.push('THIN_PEERS');
    if (odds.n < 5) flags.push('FEW_CATEGORY_PEERS');
    return {
      p, age, mult, peerN: n, growthPct, momentum, ageFactor, implied, odds,
      gas, capital, hold, estCost, expected, verdict, flags,
    };
  });
  scored.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  const board: BoardRow[] = scored.map((s, i) => ({
    rank: i + 1, slug: s.p.slug, name: s.p.name, category: s.p.category, chains: s.p.chains,
    tvl_usd: s.p.tvl_usd, change_7d: s.p.change_7d, mcap_usd: s.p.mcap_usd, listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id, symbol: s.p.symbol, token_status: 'pre-token', age_days: s.age,
    implied_value_usd: s.implied,
    model: { peer_multiple: round4(s.mult), peer_n: s.peerN, momentum: round4(s.momentum), growth_pct: s.growthPct, age_factor: round4(s.ageFactor), age_days: s.age },
    odds: { pct: round4(s.odds.pct), peers: s.odds.n, with_token: s.odds.k },
    verdict: s.verdict, est_cost_usd: s.estCost, capital_usd: s.capital, hold_days: s.hold,
    expected_value_usd: s.expected, flags: s.flags,
    farm_steps: farmSteps(s.p, s.age, s.gas).map(stepText),
  }));
  const peerNote = `Peer multiple: shrunk median mcap/TVL of ${mcapPeers.length} token-bearing peers (prior ${PRIOR_PEERS}); global median ${round4(globalMed)}. Odds: shrunk peer token-record rate (prior ${PRIOR_ODDS}); global rate ${round4(globalRate)}.`;
  return { board, validation, globalMed, globalRate, peerNote };
}

function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i}`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) return 'all rows share one implied value';
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `${r.slug} has a farm step of ${t.length} characters`;
    }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

function main(): void {
  const inputArg = arg('input', '/input');
  const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
  if (!existsSync(inputFile)) {
    process.stderr.write(`token radar: no snapshot at ${inputFile}\n`);
    process.exit(2);
  }
  const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
  const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
  const { board, validation, globalMed, globalRate, peerNote } = buildBoard(snapshot);
  const issue = boardIssue(board, snapshot);
  if (issue !== null) {
    process.stderr.write(`token radar: board refused: ${issue}\n`);
    process.exit(1);
  }

  const watchSet = new Set(snapshot.watchlist);
  const live = snapshot.protocols
    .filter((p) => hasToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, change_7d: p.change_7d, symbol: p.symbol }));

  const integrity = {
    protocols: snapshot.protocols.length,
    watchlist: snapshot.watchlist.length,
    missing_growth: snapshot.protocols.filter((p) => p.change_7d === null).length,
    missing_age: snapshot.protocols.filter((p) => p.listed_at === null).length,
    extreme_moves: snapshot.protocols.filter((p) => p.change_7d !== null && Math.abs(p.change_7d) > 200).length,
    pre_token: snapshot.protocols.filter(isPreToken).length,
    with_token_record: snapshot.protocols.filter(hasToken).length,
  };

  const rows = board.map((r) => ({
    rank: r.rank, slug: r.slug, name: r.name, category: r.category, chains: r.chains,
    tvl: r.tvl_usd, chg: r.change_7d, age: r.age_days, mult: r.model.peer_multiple, mult_n: r.model.peer_n,
    mom: r.model.momentum, agef: r.model.age_factor, implied: r.implied_value_usd,
    odds: r.odds.pct, odds_n: r.odds.peers, odds_k: r.odds.with_token,
    verdict: r.verdict, cost: r.est_cost_usd, capital: r.capital_usd, hold: r.hold_days,
    ev: r.expected_value_usd, flags: r.flags, watch: watchSet.has(r.slug),
    steps: r.farm_steps, listed: r.listed_at,
  }));

  const radar = {
    as_of: snapshot.as_of, source: snapshot.source, floor: snapshot.floor_usd,
    model_version: MODEL_VERSION, board_size: board.length,
    watchlist_size: snapshot.watchlist.length,
    early_size: board.filter((r) => !watchSet.has(r.slug)).length,
    global_mult: round4(globalMed), global_rate: round4(globalRate), peer_note: peerNote,
    validation, integrity,
    thresholds: { farm_min_ev: FARM_MIN_EV, farm_max_cost: FARM_MAX_COST, wait_min_ev: WAIT_MIN_EV },
    gas_note: 'Gas figures are planning estimates in USD per transaction, by chain, not quotes.',
    rows, live,
  };

  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
  writeFileSync(join(out, 'data.js'), `window.RADAR=${JSON.stringify(radar)};\n`);

  const copyFiles = (from: string, to: string): string[] => {
    if (!existsSync(from)) return [];
    mkdirSync(to, { recursive: true });
    const copied: string[] = [];
    for (const name of readdirSync(from)) {
      if (name.startsWith('.')) continue;
      const path = join(from, name);
      if (!statSync(path).isFile()) continue;
      copyFileSync(path, join(to, name));
      copied.push(name);
    }
    return copied;
  };
  copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
  const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
  if (shots.length < 3) {
    process.stderr.write(`token radar: screenshots/ holds ${shots.length} images: hand in 3\n`);
    process.exit(1);
  }
  writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: { max: 4, max_bytes: 524_288 }, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));
  const verdicts = board.reduce((acc, r) => { acc[r.verdict] = (acc[r.verdict] ?? 0) + 1; return acc; }, {} as Record<string, number>);
  process.stdout.write(
    `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} watchlist, ${board.length} rows, verdicts ${JSON.stringify(verdicts)}\n` +
    `token radar: validation ${JSON.stringify(validation)}\n`,
  );
}

main();

// General swaps through Ekubo's Router, for any pair Ekubo routes.
//
//   1. Ekubo's quoter suggests how to sell an amount: splits, each a route of pools (fetchEkuboQuote, validated
//      strictly by parseEkuboQuote).
//   2. fitSwapPlan keeps the splits a wallet will sign for (by default DEFAULT_SWAP_ROUTE_LIMITS, at most 8 splits of
//      at most 8 hops, and no pool extension), moving the others' amounts onto them. The quoter takes no limits (3 Dec: it
//      ignores maxSplits and maxHops, and a 2M STRK quote came in 11 splits).
//   3. The Router's own quote of exactly those splits, read on chain (quoteSwapOnChain), decides: the minimum comes
//      from it, never from the quoter. A route the pools can't take whole is refused.
//   4. buildEkuboSwapCalls: the Router's deadline, the input's transfer to the Router, multi_multihop_swap,
//      clear_minimum for the output, clear for the input: the same bundle for every wallet.
//
// The Router pays `clear` to whoever calls it, so the calls must be sent together as one multicall. No wallet, signing
// or retries here; network access only through the fetch and the CallSource the caller passes.
import { uint, type IntLike } from "./math.ts";
import { MIN_SQRT_RATIO, MAX_SQRT_RATIO } from "./ekubo.ts";
import type { HokoriCall } from "./calls.ts";
import type { CallSource } from "./reads.ts";

/** Ekubo's public quoter (3 Dec 2026: `<base>/<chain ID in decimal>/<amount>/<token in>/<token out>`). */
export const EKUBO_QUOTER = "https://prod-api-quoter.ekubo.org";
/** What a quote may hold at most, as parsed: the quoter's 11 splits of up to 3 hops (3 Dec), with room. */
export const QUOTE_BOUNDS = { maxSplits: 16, maxHops: 8 } as const;
/** The default route limits: at most 8 splits of at most 8 hops, a route a wallet can check call by call before it
 *  signs. fitSwapPlan keeps a quote within them unless given others. */
export const DEFAULT_SWAP_ROUTE_LIMITS = { maxSplits: 8, maxHops: 8 } as const;
/** The defaults: 0.5% slippage, a 10-minute deadline. `agreeBps`: how far the quoter's expected
 *  output may be from the Router's own quote of the same splits before the swap is refused (a proposal: 1%). */
export const SWAP_DEFAULTS = { slippageBps: 50, deadlineSeconds: 600, agreeBps: 100 } as const;

/** One pool on a route, as the Router's RouteNode names it, with Ekubo's skip-ahead hint (gas only). */
export type SwapPool = { token0: string; token1: string; fee: bigint; tickSpacing: bigint; extension: string; skipAhead: bigint };
/** Part of the amount, sold along one route of pools from the input to the output. */
export type SwapSplit = { amount: bigint; route: SwapPool[] };
/** How `amount` of `input` is sold for `output`, in splits whose amounts add up to `amount`. */
export type SwapPlan = { input: string; output: string; amount: bigint; splits: SwapSplit[] };
/** Ekubo's quoter's answer: the plan, what it expects the swap to deliver, and the block it read. */
export type EkuboQuote = SwapPlan & { expected: bigint; block: number; priceImpact: number | null };

/** Why a quote or a swap can't be used. `code` is stable for the page: "no-route", "quoter", "malformed",
 *  "mismatch", "partial", "limits". */
export class SwapQuoteError extends Error {
  readonly code: "no-route" | "quoter" | "malformed" | "mismatch" | "partial" | "limits";
  constructor(code: SwapQuoteError["code"], message: string) {
    super(message);
    this.name = "SwapQuoteError";
    this.code = code;
  }
}

const U128 = 1n << 128n;
const U64 = 1n << 64n;
const ADDRESS_BOUND = (1n << 251n) - 256n;
const hex = (n: bigint) => `0x${n.toString(16)}`;
const bad = (why: string): never => { throw new SwapQuoteError("malformed", `Ekubo's quote ${why}`); };
/** An integer from the quoter: a decimal or 0x string, or a safe non-negative number. Never a float or a sign. */
function int(v: unknown, what: string): bigint {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === "string" && /^(0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(v)) return BigInt(v);
  return bad(`has ${what} that isn't a whole number`);
}
const addr = (v: unknown, what: string, zero = false): string => {
  const n = int(v, what);
  if (n >= ADDRESS_BOUND || (!zero && n === 0n)) bad(`has ${what} that isn't an address`);
  return hex(n);
};
const same = (a: string, b: string) => BigInt(a) === BigInt(b);
/** An address from the caller (a token or the Router), normalized. */
function address(v: IntLike, what: string): string {
  const n = uint(v, what);
  if (n === 0n || n >= ADDRESS_BOUND) throw new RangeError(`${what}: not an address`);
  return hex(n);
}

/** Checks a plan's shape: both tokens addresses and different, 1 to `maxSplits` splits whose amounts (each above zero,
 *  below 2^128) add up to the amount, each a route of 1 to `maxHops` pools (tokens in order, values in range) that
 *  connects the input to the output. Returns the plan normalized. Throws SwapQuoteError("malformed" or "limits"). */
export function checkSwapPlan(p: SwapPlan, bounds: { maxSplits: number; maxHops: number } = QUOTE_BOUNDS): SwapPlan {
  const input = address(p.input, "input"), output = address(p.output, "output");
  if (same(input, output)) throw new SwapQuoteError("malformed", "the swap's input and output are the same token");
  if (!Array.isArray(p.splits) || p.splits.length === 0) throw new SwapQuoteError("malformed", "the swap has no route");
  if (p.splits.length > bounds.maxSplits) throw new SwapQuoteError("limits", `the swap has ${p.splits.length} splits (at most ${bounds.maxSplits})`);
  let sum = 0n;
  const splits = p.splits.map(s => {
    if (typeof s.amount !== "bigint" || s.amount <= 0n || s.amount >= U128) throw new SwapQuoteError("malformed", "a split's amount is out of range");
    if (!Array.isArray(s.route) || s.route.length === 0) throw new SwapQuoteError("malformed", "a split has no pools");
    if (s.route.length > bounds.maxHops) throw new SwapQuoteError("limits", `a route has ${s.route.length} pools (at most ${bounds.maxHops})`);
    sum += s.amount;
    let running = input;
    const route = s.route.map(q => {
      const token0 = address(q.token0, "token0"), token1 = address(q.token1, "token1");
      if (!(BigInt(token0) < BigInt(token1))) throw new SwapQuoteError("malformed", "a pool's tokens aren't in order");
      for (const [v, what] of [[q.fee, "fee"], [q.tickSpacing, "tick spacing"], [q.skipAhead, "skip-ahead"]] as const) {
        if (typeof v !== "bigint" || v < 0n || v >= U128) throw new SwapQuoteError("malformed", `a pool's ${what} is out of range`);
      }
      const extension = hex(uint(q.extension, "extension"));
      if (BigInt(extension) >= ADDRESS_BOUND) throw new SwapQuoteError("malformed", "a pool's extension isn't an address");
      if (same(running, token0)) running = token1;
      else if (same(running, token1)) running = token0;
      else throw new SwapQuoteError("malformed", "a route's pools don't connect");
      return { token0, token1, fee: q.fee, tickSpacing: q.tickSpacing, extension, skipAhead: q.skipAhead };
    });
    if (!same(running, output)) throw new SwapQuoteError("malformed", "a route doesn't end in the output");
    return { amount: s.amount, route };
  });
  if (sum !== p.amount) throw new SwapQuoteError("malformed", "the splits don't add up to the amount");
  if (sum >= U128) throw new SwapQuoteError("malformed", "the amount is out of range");
  return { input, output, amount: sum, splits };
}

/** The quoter's URL for selling `amount` of `input` for `output` on `chainId` (a felt, e.g. SN_MAIN's). */
export function ekuboQuoteUrl(o: { chainId: IntLike; input: IntLike; output: IntLike; amount: IntLike }, base: string = EKUBO_QUOTER): string {
  const amount = uint(o.amount, "amount");
  if (amount === 0n || amount >= U128) throw new RangeError("amount: out of range");
  return `${base}/${uint(o.chainId, "chainId").toString(10)}/${amount}/${address(o.input, "input")}/${address(o.output, "output")}`;
}

/** The quoter's answer, checked against what was asked: every field's type and range, the splits adding up to the
 *  amount and their expected outputs to the total, every route connecting the input to the output, an exact input
 *  (no negative amount). Its own price limits are not kept: the swap sets the widest limits in each pool's selling
 *  direction and relies on the minimum (as Hokori's pool trades do). Throws SwapQuoteError. */
export function parseEkuboQuote(body: unknown, asked: { input: IntLike; output: IntLike; amount: IntLike }): EkuboQuote {
  if (body === null || typeof body !== "object" || Array.isArray(body)) bad("isn't an object");
  const b = body as Record<string, unknown>;
  if (typeof b.error === "string" || typeof b.code === "string") {
    const code = String(b.code ?? "");
    throw new SwapQuoteError(code === "insufficient_liquidity" ? "no-route" : "quoter", code === "insufficient_liquidity" ? "Ekubo has no route for this pair and amount" : `Ekubo's quoter refused: ${String(b.error ?? code).slice(0, 120)}`);
  }
  if (!Array.isArray(b.splits)) bad("has no splits");
  const splitsIn = b.splits as unknown[];
  if (splitsIn.length === 0) throw new SwapQuoteError("no-route", "Ekubo has no route for this pair and amount");
  if (splitsIn.length > QUOTE_BOUNDS.maxSplits) bad(`has ${splitsIn.length} splits`);
  const block = Number(int(b.block_number, "a block number"));
  const expected = int(b.total_calculated, "a total");
  let calculated = 0n;
  const splits: SwapSplit[] = splitsIn.map(raw => {
    if (raw === null || typeof raw !== "object") bad("has a split that isn't an object");
    const s = raw as Record<string, unknown>;
    if (typeof s.amount_specified === "string" && s.amount_specified.startsWith("-")) bad("is for an exact output (only exact inputs are used)");
    const amount = int(s.amount_specified, "a split's amount");
    calculated += int(s.amount_calculated, "a split's output");
    if (!Array.isArray(s.route) || s.route.length === 0 || s.route.length > QUOTE_BOUNDS.maxHops) bad("has a route of the wrong length");
    const route = (s.route as unknown[]).map(rawNode => {
      const n = rawNode as Record<string, unknown> | null;
      const k = (n && typeof n === "object" ? n.pool_key : null) as Record<string, unknown> | null;
      if (!k || typeof k !== "object") bad("has a pool without a key");
      return {
        token0: addr(k!.token0, "a pool token"), token1: addr(k!.token1, "a pool token"),
        fee: int(k!.fee, "a fee"), tickSpacing: int(k!.tick_spacing, "a tick spacing"),
        extension: addr(k!.extension, "an extension", true), skipAhead: int(n!.skip_ahead ?? 0, "a skip-ahead"),
      };
    });
    return { amount, route };
  });
  if (calculated !== expected) bad("has split outputs that don't add up to its total");
  if (expected === 0n) throw new SwapQuoteError("no-route", "Ekubo's route would deliver nothing");
  const plan = checkSwapPlan({ input: String(asked.input), output: String(asked.output), amount: uint(asked.amount, "amount"), splits });
  const impact = typeof b.price_impact === "number" && Number.isFinite(b.price_impact) ? b.price_impact : null;
  return { ...plan, expected, block, priceImpact: impact };
}

/** Asks Ekubo's quoter (through the caller's fetch, with a time limit) and parses its answer. A 404 with
 *  "insufficient_liquidity" is "no-route"; anything else that isn't a valid quote is "quoter" or "malformed". */
export async function fetchEkuboQuote(o: { chainId: IntLike; input: IntLike; output: IntLike; amount: IntLike; fetch?: typeof fetch; timeoutMs?: number; base?: string }): Promise<EkuboQuote> {
  const url = ekuboQuoteUrl(o, o.base);
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), o.timeoutMs ?? 5000);
  let text: string, status: number;
  try {
    const r = await (o.fetch ?? fetch)(url, { signal: ctl.signal, headers: { accept: "application/json" } });
    status = r.status;
    text = await r.text();
  } catch (e) {
    throw new SwapQuoteError("quoter", ctl.signal.aborted ? "Ekubo's quoter didn't answer in time" : `Ekubo's quoter couldn't be reached (${String((e as Error)?.message ?? e).slice(0, 80)})`);
  } finally { clearTimeout(timer); }
  if (text.length > 1_000_000) throw new SwapQuoteError("quoter", "Ekubo's quoter sent too much");
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new SwapQuoteError("quoter", `Ekubo's quoter answered ${status} without a quote`); }
  if (status !== 200 && !(body && typeof body === "object" && "code" in (body as object))) throw new SwapQuoteError("quoter", `Ekubo's quoter answered ${status}`);
  return parseEkuboQuote(body, o);
}

/** The tokens a plan passes through on the way (neither its input nor its output), and the pool extensions it uses:
 *  what a wallet that checks routes looks at before it signs. */
export function swapPlanTokens(p: SwapPlan): { intermediates: string[]; extensions: string[] } {
  const inner = new Set<string>(), ext = new Set<string>();
  for (const s of p.splits) for (const q of s.route) {
    for (const t of [q.token0, q.token1]) if (!same(t, p.input) && !same(t, p.output)) inner.add(hex(BigInt(t)));
    if (BigInt(q.extension) !== 0n) ext.add(hex(BigInt(q.extension)));
  }
  return { intermediates: [...inner], extensions: [...ext] };
}

/** The plan a wallet will sign: only splits within `limits` whose every pool `allow`s (by default: no extension), the
 *  largest first up to `maxSplits`; the dropped splits' amounts are moved onto the kept ones in proportion, so the
 *  whole amount is still sold. Returns the plan and what was dropped, or null when no split qualifies. The kept
 *  routes then carry more than the quoter planned: only the Router's own quote of the result says what it delivers. */
export function fitSwapPlan(p: SwapPlan, o: { maxSplits?: number; maxHops?: number; allow?: (pool: SwapPool) => boolean } = {}): { plan: SwapPlan; dropped: number } | null {
  const maxSplits = o.maxSplits ?? DEFAULT_SWAP_ROUTE_LIMITS.maxSplits, maxHops = o.maxHops ?? DEFAULT_SWAP_ROUTE_LIMITS.maxHops;
  const allow = o.allow ?? ((q: SwapPool) => BigInt(q.extension) === 0n);
  const ok = p.splits.filter(s => s.route.length <= maxHops && s.route.every(allow));
  const kept = [...ok].sort((a, b) => (a.amount === b.amount ? 0 : a.amount > b.amount ? -1 : 1)).slice(0, maxSplits);
  if (kept.length === 0) return null;
  const keptSum = kept.reduce((t, s) => t + s.amount, 0n), moved = p.amount - keptSum;
  let given = 0n;
  const splits = kept.map(s => { const extra = (moved * s.amount) / keptSum; given += extra; return { amount: s.amount + extra, route: s.route }; });
  splits[0] = { ...splits[0], amount: splits[0].amount + (moved - given) };   // the rounding remainder, to the largest
  return { plan: checkSwapPlan({ input: p.input, output: p.output, amount: p.amount, splits }, { maxSplits, maxHops }), dropped: p.splits.length - kept.length };
}

/** The Router's `Array<Swap>` calldata for a plan: per split, its route (each pool's key, the widest price limit in
 *  its selling direction, the skip-ahead hint) and the exact input amount. */
export function swapsCalldata(p: SwapPlan): string[] {
  const plan = checkSwapPlan(p);
  const out = [hex(BigInt(plan.splits.length))];
  for (const s of plan.splits) {
    out.push(hex(BigInt(s.route.length)));
    let selling = plan.input;
    for (const q of s.route) {
      const sellsToken0 = same(selling, q.token0);
      const limit = sellsToken0 ? MIN_SQRT_RATIO : MAX_SQRT_RATIO;   // selling token0 lowers the price: towards MIN
      out.push(q.token0, q.token1, hex(q.fee), hex(q.tickSpacing), q.extension, hex(limit % U128), hex(limit / U128), hex(q.skipAhead));
      selling = sellsToken0 ? q.token1 : q.token0;
    }
    out.push(plan.input, hex(s.amount), "0x0");   // TokenAmount { token, amount: i129 { mag, sign: false } }: exact input
  }
  return out;
}

/** The Router's own quote of exactly this plan (`quote_multi_multihop_swap`, a view): what each split delivers and the
 *  total. Each hop must take all it's given (the first hop the split's amount, each next hop the previous one's
 *  output), or the swap would leave tokens in the Router: refused as "partial". */
export async function quoteSwapOnChain(source: CallSource, router: IntLike, p: SwapPlan, block?: number | "latest"): Promise<{ perSplit: bigint[]; total: bigint }> {
  const plan = checkSwapPlan(p);
  const r = await source.callContract({ contractAddress: address(router, "router"), entrypoint: "quote_multi_multihop_swap", calldata: swapsCalldata(plan) }, block ?? "latest");
  const felts = r.map(v => BigInt(v));
  let i = 0;
  const next = () => { if (i >= felts.length) throw new SwapQuoteError("malformed", "the Router's quote is shorter than the plan"); return felts[i++]; };
  const i129 = () => { const mag = next(), sign = next(); if (mag >= U128 || sign > 1n) throw new SwapQuoteError("malformed", "the Router's quote has a value out of range"); return { mag, negative: sign === 1n && mag !== 0n }; };
  if (next() !== BigInt(plan.splits.length)) throw new SwapQuoteError("malformed", "the Router quoted a different number of splits");
  const perSplit = plan.splits.map(s => {
    if (next() !== BigInt(s.route.length)) throw new SwapQuoteError("malformed", "the Router quoted a route of a different length");
    let selling = plan.input, given = s.amount;
    for (const q of s.route) {
      const a0 = i129(), a1 = i129();
      const sellsToken0 = same(selling, q.token0);
      const into = sellsToken0 ? a0 : a1, outOf = sellsToken0 ? a1 : a0;
      if (into.negative || (outOf.mag !== 0n && !outOf.negative)) throw new SwapQuoteError("malformed", "the Router's quote moves a pool the wrong way");
      if (into.mag !== given) throw new SwapQuoteError("partial", "a route's pools can't take the whole amount: the swap would leave tokens in Ekubo's Router");
      given = outOf.mag;
      selling = sellsToken0 ? q.token1 : q.token0;
    }
    return given;
  });
  if (i !== felts.length) throw new SwapQuoteError("malformed", "the Router's quote is longer than the plan");
  const total = perSplit.reduce((t, x) => t + x, 0n);
  if (total === 0n) throw new SwapQuoteError("no-route", "the route would deliver nothing");
  return { perSplit, total };
}

/** Whether two amounts for the same swap are within `bps` of each other (of the larger). */
export function quotesAgree(a: bigint, b: bigint, bps: number = SWAP_DEFAULTS.agreeBps): boolean {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new RangeError("bps: out of range");
  const hi = a > b ? a : b, lo = a > b ? b : a;
  return (hi - lo) * 10_000n <= BigInt(bps) * hi;
}

/** The least the swap may deliver: the Router's own quote less the slippage, rounded down; never zero. */
export function minimumAfterSlippage(expected: bigint, slippageBps: number = SWAP_DEFAULTS.slippageBps): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) throw new RangeError("slippageBps: out of range");
  const min = (expected * BigInt(10_000 - slippageBps)) / 10_000n;
  if (min <= 0n) throw new SwapQuoteError("limits", "the swap is too small to have a minimum above zero");
  return min;
}

/** The swap's calls, to send as ONE multicall: `Router.expires(deadline)`, the input's transfer to the Router (the
 *  whole amount), `multi_multihop_swap` (the plan), `clear_minimum(output, minimum)` (pays the caller at least the
 *  minimum, or reverts) and `clear(input)` (refunds anything a partial fill left). `minimum` above zero; `deadline` in
 *  unix seconds. Never send the transfer alone: tokens left in the Router go to whoever clears them first. */
export function buildEkuboSwapCalls(o: { router: IntLike; plan: SwapPlan; minimum: IntLike; deadline: IntLike }): HokoriCall[] {
  const plan = checkSwapPlan(o.plan);
  const router = address(o.router, "router");
  const minimum = uint(o.minimum, "minimum"), deadline = uint(o.deadline, "deadline");
  if (minimum === 0n || minimum >= 1n << 256n) throw new RangeError("minimum: must be above zero");
  if (deadline === 0n || deadline >= U64) throw new RangeError("deadline: out of range");
  if (deadline >= 100_000_000_000n) throw new RangeError("deadline: expected unix seconds, not milliseconds");
  const u256 = (n: bigint) => [hex(n % U128), hex(n / U128)];
  return [
    { contractAddress: router, entrypoint: "expires", calldata: [hex(deadline)] },
    { contractAddress: plan.input, entrypoint: "transfer", calldata: [router, ...u256(plan.amount)] },
    { contractAddress: router, entrypoint: "multi_multihop_swap", calldata: swapsCalldata(plan) },
    { contractAddress: router, entrypoint: "clear_minimum", calldata: [plan.output, ...u256(minimum)] },
    { contractAddress: router, entrypoint: "clear", calldata: [plan.input] },
  ];
}

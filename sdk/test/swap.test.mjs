// General Ekubo swaps: the quoter's answers (invented ones, in its shape: ekubo-quotes-synthetic.mjs) parsed and
// checked; tampered answers refused; quotes fitted to the default route limits; the calls built; the Router's own quote
// decoded. No network, and nothing from outside the SDK.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EKUBO_QUOTER, DEFAULT_SWAP_ROUTE_LIMITS, SwapQuoteError, buildEkuboSwapCalls, ekuboQuoteUrl, fetchEkuboQuote, fitSwapPlan,
  minimumAfterSlippage, parseEkuboQuote, quoteSwapOnChain, quotesAgree, swapPlanTokens, swapsCalldata,
  MIN_SQRT_RATIO, MAX_SQRT_RATIO,
} from "../src/index.ts";
import { answers, tokens } from "./ekubo-quotes-synthetic.mjs";

const F = { tokens, answers };
const T = F.tokens;
const ROUTER = "0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e";
const answer = name => { const a = F.answers.find(x => x.name.startsWith(name)); assert.ok(a, name); return a; };
const asked = a => ({ input: T[a.input], output: T[a.output], amount: a.amount });
const quoted = name => { const a = answer(name); return parseEkuboQuote(a.body, asked(a)); };
const clone = x => JSON.parse(JSON.stringify(x));
const same = (a, b) => BigInt(a) === BigInt(b);
const code = c => e => e instanceof SwapQuoteError && e.code === c;

test("the quoter's recorded answers parse: one pool, splits, hops; amounts and outputs add up", () => {
  for (const a of F.answers.filter(x => x.status === 200)) {
    const q = parseEkuboQuote(a.body, asked(a));
    assert.equal(q.splits.length, a.body.splits.length, a.name);
    assert.equal(q.splits.reduce((t, s) => t + s.amount, 0n), BigInt(a.amount), `${a.name}: the splits sell the whole amount`);
    assert.equal(q.expected, BigInt(a.body.total_calculated));
    assert.equal(q.block, a.body.block_number);
    for (const s of q.splits) {   // each route runs from the input to the output
      let t = q.input;
      for (const p of s.route) t = same(t, p.token0) ? p.token1 : p.token0;
      assert.ok(same(t, q.output), `${a.name}: a route ends in the output`);
    }
  }
  assert.equal(quoted("one pool").splits[0].route.length, 1);
  assert.ok(quoted("a split: some routes").splits.length > DEFAULT_SWAP_ROUTE_LIMITS.maxSplits, "the quoter's split count can exceed the limit (11 here)");
  assert.equal(quoted("hops: two pools").splits[0].route.length, 2);
});

test("no route: the quoter's 404 is 'no-route'; other errors are the quoter's", () => {
  const a = answer("no route");
  assert.throws(() => parseEkuboQuote(a.body, asked(a)), code("no-route"));
  assert.throws(() => parseEkuboQuote({ code: "rate_limited", error: "slow down" }, asked(answer("one pool"))), code("quoter"));
});

test("a quote that doesn't answer what was asked, or is malformed, is refused", () => {
  const a = answer("hops: two pools"), base = a.body;
  const refuse = (mutate, what, want = "malformed", ask = asked(a)) => {
    const b = clone(base); mutate(b);
    assert.throws(() => parseEkuboQuote(b, ask), code(want), what);
  };
  assert.throws(() => parseEkuboQuote(base, { ...asked(a), output: T.PAY }), code("malformed"), "another output");
  assert.throws(() => parseEkuboQuote(base, { ...asked(a), amount: BigInt(a.amount) + 1n }), code("malformed"), "another amount");
  refuse(b => { b.splits[0].amount_specified = String(BigInt(b.splits[0].amount_specified) - 1n); }, "the splits don't add up");
  refuse(b => { b.splits[0].amount_specified = "-" + b.splits[0].amount_specified; }, "an exact output");
  refuse(b => { b.splits[0].amount_calculated = String(BigInt(b.splits[0].amount_calculated) + 1n); }, "outputs that don't add up to the total");
  refuse(b => { const k = b.splits[0].route[0].pool_key; [k.token0, k.token1] = [k.token1, k.token0]; }, "a pool's tokens out of order");
  refuse(b => {   // the second pool trades OTHER/GET, but the first one paid out another token
    const [t0, t1] = BigInt(T.OTHER) < BigInt(T.GET) ? [T.OTHER, T.GET] : [T.GET, T.OTHER];
    Object.assign(b.splits[0].route[1].pool_key, { token0: t0, token1: t1 });
  }, "a route whose pools don't connect");
  refuse(b => { b.splits[0].route[0].pool_key.fee = 0.5; }, "a fraction");
  refuse(b => { b.splits[0].route[0].pool_key.fee = "1e5"; }, "an exponent");
  refuse(b => { b.splits[0].route[0].pool_key.fee = String(1n << 128n); }, "a fee out of range");
  refuse(b => { b.splits = Array.from({ length: 17 }, () => b.splits[0]); }, "17 splits");
  refuse(b => { b.splits[0].route = []; }, "an empty route");
  refuse(b => { delete b.splits[0].route[0].pool_key; }, "a pool with no key");
  assert.throws(() => parseEkuboQuote([], asked(a)), code("malformed"), "not an object");
  assert.throws(() => parseEkuboQuote(null, asked(a)), code("malformed"), "null");
});

test("fitting to the default route limits: at most 8 splits, no pool extension, the whole amount still sold", () => {
  const q = quoted("a split: some routes");
  assert.ok(swapPlanTokens(q).extensions.length > 0, "the recorded quote uses pools with extensions");
  const fit = fitSwapPlan(q);
  assert.ok(fit, "some splits qualify");
  assert.ok(fit.plan.splits.length <= DEFAULT_SWAP_ROUTE_LIMITS.maxSplits);
  assert.equal(swapPlanTokens(fit.plan).extensions.length, 0);
  assert.equal(fit.plan.splits.reduce((t, s) => t + s.amount, 0n), q.amount);
  assert.equal(fit.dropped, q.splits.length - fit.plan.splits.length);
  // Nothing qualifies: every route through an extension.
  const ext = { ...q, splits: q.splits.filter(s => s.route.some(p => BigInt(p.extension) !== 0n)) };
  ext.amount = ext.splits.reduce((t, s) => t + s.amount, 0n);
  assert.equal(fitSwapPlan(ext), null);
  // A plan already within the limits is unchanged.
  const one = quoted("one pool");
  assert.deepEqual(fitSwapPlan(one).plan.splits, one.splits);
  assert.equal(fitSwapPlan(one).dropped, 0);
  // Every route through an extension: no plan; the page says the pair has no route.
  assert.equal(fitSwapPlan(quoted("hops: extensions only")), null);
});

test("the swap's calls: the Router's five steps, in order", () => {
  for (const name of ["one pool", "a split: some routes", "a split: no extensions", "hops: two pools"]) {
    const { plan } = fitSwapPlan(quoted(name));
    const calls = buildEkuboSwapCalls({ router: ROUTER, plan, minimum: 12345n, deadline: 1_800_000_000n });
    assert.deepEqual(calls.map(c => c.entrypoint), ["expires", "transfer", "multi_multihop_swap", "clear_minimum", "clear"], name);
    const [expires, transfer, , clearMin, clear] = calls;
    assert.ok([expires, calls[2], clearMin, clear].every(c => same(c.contractAddress, ROUTER)), `${name}: every step but the transfer is the Router's`);
    assert.ok(same(transfer.contractAddress, plan.input), `${name}: the input token pays`);
    assert.deepEqual(transfer.calldata.map(BigInt), [BigInt(ROUTER), plan.amount & ((1n << 128n) - 1n), plan.amount >> 128n], `${name}: the Router, the whole amount`);
    assert.deepEqual(clearMin.calldata.map(BigInt), [BigInt(plan.output), 12345n, 0n], `${name}: at least the minimum of the output`);
    assert.deepEqual(expires.calldata.map(BigInt), [1_800_000_000n]);
  }
});

test("each pool's price limit is the widest in its selling direction", () => {
  const { plan } = fitSwapPlan(quoted("hops: two pools"));
  const d = swapsCalldata(plan).map(BigInt);
  let selling = BigInt(plan.input), i = 2;   // [splits, hops, node…]
  for (const p of plan.splits[0].route) {
    const limit = d[i + 5] + (d[i + 6] << 128n);
    assert.equal(limit, selling === BigInt(p.token0) ? MIN_SQRT_RATIO : MAX_SQRT_RATIO);
    selling = selling === BigInt(p.token0) ? BigInt(p.token1) : BigInt(p.token0);
    i += 8;
  }
  assert.deepEqual(d.slice(i), [BigInt(plan.input), plan.splits[0].amount, 0n], "an exact input");
});

test("the builder refuses a zero minimum, a deadline in milliseconds, and a broken plan", () => {
  const { plan } = fitSwapPlan(quoted("one pool"));
  const ok = { router: ROUTER, plan, minimum: 1n, deadline: 1_800_000_000n };
  assert.throws(() => buildEkuboSwapCalls({ ...ok, minimum: 0n }), /minimum/);
  assert.throws(() => buildEkuboSwapCalls({ ...ok, deadline: 1_800_000_000_000n }), /milliseconds/);
  assert.throws(() => buildEkuboSwapCalls({ ...ok, router: "0x0" }), /router/);
  assert.throws(() => buildEkuboSwapCalls({ ...ok, plan: { ...plan, amount: plan.amount + 1n } }), code("malformed"));
  assert.throws(() => buildEkuboSwapCalls({ ...ok, plan: { ...plan, output: plan.input } }), code("malformed"));
});

/** The Router's `Array<Array<Delta>>` for a plan, each hop taking `take(split, hop, given)` and paying out `pay(…)`. */
function deltas(plan, pay, take = (s, h, given) => given) {
  const out = [BigInt(plan.splits.length)];
  plan.splits.forEach((s, si) => {
    out.push(BigInt(s.route.length));
    let selling = BigInt(plan.input), given = s.amount;
    s.route.forEach((p, h) => {
      const into = take(si, h, given), outOf = pay(si, h, into);
      const t0 = selling === BigInt(p.token0);
      const a0 = t0 ? [into, 0n] : [outOf, 1n], a1 = t0 ? [outOf, 1n] : [into, 0n];
      out.push(...a0, ...a1);
      given = outOf;
      selling = t0 ? BigInt(p.token1) : BigInt(p.token0);
    });
  });
  return out.map(n => "0x" + n.toString(16));
}

test("the Router's own quote: each split's output, every hop taking all it's given; a partial fill is refused", async () => {
  const { plan } = fitSwapPlan(quoted("a split: no extensions"));
  let asked;
  const source = r => ({ callContract: async (c, block) => { asked = { c, block }; return r; } });
  const pay = (s, h, into) => into / 2n + BigInt(s);   // any consistent amounts
  const got = await quoteSwapOnChain(source(deltas(plan, pay)), ROUTER, plan, 123);
  assert.equal(asked.c.entrypoint, "quote_multi_multihop_swap");
  assert.ok(same(asked.c.contractAddress, ROUTER));
  assert.deepEqual(asked.c.calldata, swapsCalldata(plan));
  assert.equal(asked.block, 123, "at the block asked (the quoter's, to compare like with like)");
  assert.equal(got.perSplit.length, plan.splits.length);
  assert.equal(got.total, got.perSplit.reduce((t, x) => t + x, 0n));

  await assert.rejects(quoteSwapOnChain(source(deltas(plan, pay, (s, h, g) => (s === 0 && h === 0 ? g - 1n : g))), ROUTER, plan), code("partial"), "the first pool takes less than the split");
  const twoHops = plan.splits.findIndex(s => s.route.length > 1);
  await assert.rejects(quoteSwapOnChain(source(deltas(plan, pay, (s, h, g) => (s === twoHops && h === 1 ? g - 1n : g))), ROUTER, plan), code("partial"), "a later pool takes less than the one before paid out");
  const d = deltas(plan, pay);
  await assert.rejects(quoteSwapOnChain(source(["0x1", ...d.slice(1)]), ROUTER, plan), code("malformed"), "another split count");
  await assert.rejects(quoteSwapOnChain(source([...d, "0x0"]), ROUTER, plan), code("malformed"), "trailing values");
  await assert.rejects(quoteSwapOnChain(source(d.slice(0, -1)), ROUTER, plan), code("malformed"), "too short");
  const flipped = [...d]; flipped[3] = flipped[5] = "0x1";   // [splits, hops, amount0 mag, sign, amount1 mag, sign]: both negative
  await assert.rejects(quoteSwapOnChain(source(flipped), ROUTER, plan), code("malformed"), "a pool moved the wrong way");
});

test("slippage and agreement arithmetic", () => {
  assert.equal(minimumAfterSlippage(100_000n), 99_500n, "0.5% by default");
  assert.equal(minimumAfterSlippage(100_000n, 0), 100_000n);
  assert.equal(minimumAfterSlippage(199n, 50), 198n, "rounded down");
  assert.throws(() => minimumAfterSlippage(1n, 50), code("limits"), "never zero");
  assert.throws(() => minimumAfterSlippage(100n, 10_000), RangeError);
  assert.equal(quotesAgree(1000n, 990n, 100), true);
  assert.equal(quotesAgree(1000n, 989n, 100), false);
  assert.equal(quotesAgree(989n, 1000n, 100), false, "either way round");
  assert.equal(quotesAgree(5n, 5n, 0), true);
});

test("the quoter's URL, and fetching: an answer, no route, an error page, no answer in time", async () => {
  const one = answer("one pool");
  const url = ekuboQuoteUrl({ chainId: "0x534e5f4d41494e", ...asked(one) });
  assert.equal(url, `${EKUBO_QUOTER}/23448594291968334/${one.amount}/${BigInt(T.PAY).toString(16).replace(/^/, "0x")}/${"0x" + BigInt(T.GET).toString(16)}`);
  const fake = (status, body) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  const q = await fetchEkuboQuote({ chainId: "0x534e5f4d41494e", ...asked(one), fetch: fake(200, one.body) });
  assert.equal(q.expected, BigInt(one.body.total_calculated));
  const none = answer("no route");
  await assert.rejects(fetchEkuboQuote({ chainId: "0x534e5f4d41494e", ...asked(none), fetch: fake(404, none.body) }), code("no-route"));
  await assert.rejects(fetchEkuboQuote({ chainId: "0x534e5f4d41494e", ...asked(one), fetch: fake(502, "<html>bad gateway</html>") }), code("quoter"));
  await assert.rejects(fetchEkuboQuote({ chainId: "0x534e5f4d41494e", ...asked(one), fetch: fake(500, { message: "oops" }) }), code("quoter"));
  const never = (u, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  await assert.rejects(fetchEkuboQuote({ chainId: "0x534e5f4d41494e", ...asked(one), fetch: never, timeoutMs: 50 }), e => code("quoter")(e) && /in time/.test(e.message));
});

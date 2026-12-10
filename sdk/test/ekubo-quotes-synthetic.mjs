// Invented answers in the shape of Ekubo's quoter (prod-api-quoter.ekubo.org): made-up tokens, pools and amounts, for
// the swap tests. They cover one pool, a split whose routes partly go through pool extensions, a split of eleven routes
// without any, a two-pool route, a pair routed only through extensions, and no route. None of it is chain data: the
// tokens and extensions are placeholder addresses, and the amounts are chosen only to add up.
const addr = n => "0x" + n.toString(16).padStart(64, "0");
const token = n => addr(0x7a00n + BigInt(n));
const extension = n => addr(0x7e00n + BigInt(n));

/** The tokens, by name: PAY and GET are a pair, MID and OTHER the tokens routes pass through, NOPE has no pools. */
export const tokens = { PAY: token(1), GET: token(2), MID: token(3), OTHER: token(4), NOPE: token(5) };
const NO_EXTENSION = addr(0n);

/** A pool between two tokens (in the order Ekubo keys them), with a fee tier and an optional extension. */
function pool(a, b, { fee = 1n << 120n, tickSpacing = 1000, ext = NO_EXTENSION } = {}) {
  const [token0, token1] = BigInt(tokens[a]) < BigInt(tokens[b]) ? [tokens[a], tokens[b]] : [tokens[b], tokens[a]];
  return { pool_key: { token0, token1, fee: String(fee), tick_spacing: tickSpacing, extension: ext }, sqrt_ratio_limit: "0x1000000000000000000000000", skip_ahead: 0 };
}
const OTHER_FEE = { fee: 1n << 118n, tickSpacing: 200 };

/** A quoter's answer: each split's amount and output, the total, and the fields every answer carries. */
function answer(name, input, output, amount, splits) {
  const body = {
    block_number: 1_000_000 + splits.length, block_hash: addr(0xb10cn), quote_timestamp: 1_800_000_000,
    total_calculated: String(splits.reduce((t, s) => t + s.out, 0n)), estimated_gas_cost: "4000000", price_impact: 0.001,
    splits: splits.map(s => ({ amount_specified: String(s.amount), amount_calculated: String(s.out), route: s.route })),
  };
  if (splits.reduce((t, s) => t + s.amount, 0n) !== amount) throw new Error(`${name}: the splits don't add up`);
  return { name, status: 200, input, output, amount: String(amount), body };
}
const E18 = 10n ** 18n;
const split = (amount, out, ...route) => ({ amount, out, route });

export const answers = [
  answer("one pool: 10 PAY to GET", "PAY", "GET", 10n * E18, [split(10n * E18, 25_000_000n, pool("PAY", "GET"))]),

  // Eleven routes, four of them through pools with extensions.
  answer("a split: some routes through extensions, 2,000,000 PAY to GET", "PAY", "GET", 2_000_000n * E18, [
    split(400_000n * E18, 990_000_000_000n, pool("PAY", "GET")),
    split(300_000n * E18, 740_000_000_000n, pool("PAY", "MID"), pool("MID", "GET")),
    split(250_000n * E18, 610_000_000_000n, pool("PAY", "OTHER"), pool("OTHER", "GET")),
    split(200_000n * E18, 490_000_000_000n, pool("PAY", "GET", OTHER_FEE)),
    split(150_000n * E18, 360_000_000_000n, pool("PAY", "MID"), pool("MID", "OTHER"), pool("OTHER", "GET")),
    split(150_000n * E18, 355_000_000_000n, pool("PAY", "MID", OTHER_FEE), pool("MID", "GET")),
    split(150_000n * E18, 350_000_000_000n, pool("PAY", "OTHER"), pool("OTHER", "GET", OTHER_FEE)),
    split(120_000n * E18, 280_000_000_000n, pool("PAY", "MID"), pool("MID", "GET", { ext: extension(1) })),
    split(100_000n * E18, 230_000_000_000n, pool("PAY", "GET", { ext: extension(1) })),
    split(100_000n * E18, 225_000_000_000n, pool("PAY", "MID", { ext: extension(2) }), pool("MID", "OTHER", { ext: extension(2) }), pool("OTHER", "GET")),
    split(80_000n * E18, 180_000_000_000n, pool("PAY", "OTHER", { ext: extension(1) }), pool("OTHER", "MID", { ext: extension(2) }), pool("MID", "GET")),
  ]),

  // Eleven routes, none through an extension: more than a wallet's eight, so fitting keeps eight.
  answer("a split: no extensions, 300 MID to GET", "MID", "GET", 300n * E18, [
    split(60n * E18, 900_000_000n, pool("MID", "GET")),
    split(50n * E18, 745_000_000n, pool("MID", "PAY"), pool("PAY", "GET")),
    split(40n * E18, 596_000_000n, pool("MID", "OTHER"), pool("OTHER", "GET")),
    split(30n * E18, 447_000_000n, pool("MID", "GET", OTHER_FEE)),
    split(25n * E18, 372_000_000n, pool("MID", "PAY"), pool("PAY", "OTHER"), pool("OTHER", "GET")),
    split(25n * E18, 371_000_000n, pool("MID", "PAY", OTHER_FEE), pool("PAY", "GET")),
    split(20n * E18, 297_000_000n, pool("MID", "OTHER", OTHER_FEE), pool("OTHER", "GET")),
    split(15n * E18, 222_000_000n, pool("MID", "PAY"), pool("PAY", "GET", OTHER_FEE)),
    split(15n * E18, 221_000_000n, pool("MID", "OTHER"), pool("OTHER", "GET", OTHER_FEE)),
    split(10n * E18, 148_000_000n, pool("MID", "OTHER"), pool("OTHER", "PAY"), pool("PAY", "GET")),
    split(10n * E18, 147_000_000n, pool("MID", "PAY", OTHER_FEE), pool("PAY", "OTHER"), pool("OTHER", "GET")),
  ]),

  answer("hops: two pools, 5,000 OTHER to GET through MID", "OTHER", "GET", 5_000n * E18, [
    split(5_000n * E18, 41_000_000n, pool("OTHER", "MID"), pool("MID", "GET")),
  ]),

  // Every route goes through at least one pool with an extension.
  answer("hops: extensions only, 100 OTHER to PAY", "OTHER", "PAY", 100n * E18, [
    split(40n * E18, 39n * E18, pool("OTHER", "PAY", { ext: extension(1) })),
    split(30n * E18, 29n * E18, pool("OTHER", "MID", { ext: extension(2) }), pool("MID", "PAY")),
    split(20n * E18, 19n * E18, pool("OTHER", "GET", { ext: extension(1) }), pool("GET", "PAY")),
    split(10n * E18, 9n * E18, pool("OTHER", "MID"), pool("MID", "GET", { ext: extension(2) }), pool("GET", "PAY")),
  ]),

  { name: "no route: PAY to a token with no pools", status: 404, input: "PAY", output: "NOPE", amount: String(E18),
    body: { code: "insufficient_liquidity", error: `Insufficient liquidity in the routes from ${tokens.PAY} to ${tokens.NOPE}` } },
];

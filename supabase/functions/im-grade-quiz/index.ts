// ============================================================================
//  im-grade-quiz  —  server-side grading for Intro Micro chapter quizzes / exams.
//  (2026-11-29: + Consumer Choice cc8_ items for the textbook-aligned curriculum)
//
//  Receives a list of answered questions, each identified by { generator_id,
//  seed, submitted }. For each, it REGENERATES the exact question the student
//  saw (same generator + same seed => same params => same correct answer) and
//  grades it. The correct answers never leave the server.
//
//   * MC / numeric  -> auto-graded deterministically.
//   * written(short) -> graded by an LLM against the item's rubric (ai_score +
//                       ai_feedback), best-effort; if the AI call fails the item
//                       is stored ungraded (points pending instructor review).
//
//  Writes one im_exam_attempt row per item (with seed + params for review),
//  then returns the aggregate score.
//
//  IMPORTANT: the generator port below MUST stay in lockstep with the browser
//  im-generators.js. Both are deterministic pure functions on the same seed.
//
//  Deploy:  supabase functions deploy im-grade-quiz --no-verify-jwt
//  Env: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY,
//       AI grading (optional — pick ONE provider, or none for manual review):
//         ANTHROPIC_API_KEY   -> grade written answers with Claude
//         GEMINI_API_KEY      -> grade written answers with Google Gemini (free tier)
//         AI_PROVIDER         -> optional 'anthropic'|'gemini' to force one if both keys set
//       If no key is set, written answers are saved as pending instructor review.
// ============================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

// ---------------------------------------------------------------------------
//  GENERATOR PORT (mirror of im-generators.js — keep identical math)
// ---------------------------------------------------------------------------
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ri = (r: () => number, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const pick = (r: () => number, arr: number[]) => arr[Math.floor(r() * arr.length)];
const round2 = (x: number) => Math.round(x * 100) / 100;
const pk = <T>(r: () => number, arr: T[]): T => arr[Math.floor(r() * arr.length)];

function shuffleWithAnswer(r: () => number, options: string[], correctIdx: number) {
  const idx = options.map((_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  return { options: idx.map((k) => options[k]), correctIndex: idx.indexOf(correctIdx) };
}

type Built = {
  kind: "numeric" | "mc" | "short";
  answer: number | null;
  tolerance?: number;
  points: number;
  prompt: string;
  rubric?: string;
  options?: string[];
};

// Each generator returns the same shape the browser does. Only the fields the
// grader needs (kind, answer, tolerance, points, prompt, rubric) matter here.
const GEN: Record<string, (r: () => number) => Built> = {
  sd_equilibrium(r) {
    const b = pick(r, [1, 2]); const d = pick(r, [1, 2]);
    const qStar = ri(r, 3, 8); const c = ri(r, 1, 4);
    const pStar = c + d * qStar; const a = pStar + b * qStar;
    const askP = r() < 0.5;
    return { kind: "numeric", points: 1, tolerance: 0.01,
      answer: askP ? pStar : qStar,
      prompt: "equilibrium " + (askP ? "price" : "quantity") };
  },
  sd_equilibrium_graph(r) {
    const b = pick(r, [1, 2]); const d = pick(r, [1, 2]);
    const qStar = ri(r, 3, 8); const c = ri(r, 1, 4);
    const pStar = c + d * qStar; const a = pStar + b * qStar;
    const askP = r() < 0.5;
    return { kind: "numeric", points: 2, tolerance: 0.01,
      answer: askP ? pStar : qStar, prompt: "equilibrium from graph" };
  },
  sd_shift_effect(r) {
    const shocks = [
      { curve: "D", dir: +1 }, { curve: "D", dir: -1 },
      { curve: "S", dir: -1 }, { curve: "S", dir: +1 },
      { curve: "D", dir: +1 }, { curve: "S", dir: +1 },
    ];
    const s = shocks[Math.floor(r() * shocks.length)];
    let pUp: boolean, qUp: boolean;
    if (s.curve === "D") { pUp = s.dir > 0; qUp = s.dir > 0; }
    else { pUp = s.dir < 0; qUp = s.dir > 0; }
    const opts = ["Price rises, quantity rises", "Price rises, quantity falls",
      "Price falls, quantity rises", "Price falls, quantity falls"];
    const correct = (pUp && qUp) ? 0 : (pUp && !qUp) ? 1 : (!pUp && qUp) ? 2 : 3;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 1, answer: sh.correctIndex, options: sh.options, prompt: "shift effect" };
  },
  sd_consumer_surplus(r) {
    const b = pick(r, [1, 2]); const d = pick(r, [1, 2]);
    const qStar = ri(r, 3, 7); const c = ri(r, 1, 4);
    const pStar = c + d * qStar; const a = pStar + b * qStar;
    const cs = 0.5 * qStar * (a - pStar);
    return { kind: "numeric", points: 2, tolerance: 0.5, answer: round2(cs), prompt: "consumer surplus" };
  },
  sd_producer_surplus(r) {
    const b = pick(r, [1, 2]); const d = pick(r, [1, 2]);
    const qStar = ri(r, 3, 7); const c = ri(r, 1, 4);
    const pStar = c + d * qStar; const a = pStar + b * qStar;
    const ps = 0.5 * qStar * (pStar - c);
    return { kind: "numeric", points: 2, tolerance: 0.5, answer: round2(ps), prompt: "producer surplus" };
  },
  sd_total_surplus(r) {
    const b = pick(r, [1, 2]); const d = pick(r, [1, 2]);
    const qStar = ri(r, 3, 7); const c = ri(r, 1, 4);
    const pStar = c + d * qStar; const a = pStar + b * qStar;
    const ts = 0.5 * qStar * (a - c);
    return { kind: "numeric", points: 2, tolerance: 0.5, answer: round2(ts), prompt: "total surplus" };
  },
  sd_qd_at_price(r) {
    const a = ri(r, 10, 20); const b = pick(r, [1, 2]);
    const qd = ri(r, 2, 7); const price = a - b * qd;
    return { kind: "numeric", points: 1, tolerance: 0.01, answer: qd, prompt: "qd at price" };
  },
  sd_surplus_shortage(r) {
    const b = pick(r, [1, 2]); const d = pick(r, [1, 2]);
    const qStar = ri(r, 3, 7); const c = ri(r, 1, 4);
    const pStar = c + d * qStar; const a = pStar + b * qStar;
    const above = r() < 0.5;
    const setP = above ? pStar + ri(r, 1, 3) : pStar - ri(r, 1, 3);
    const opts = ["a surplus (excess supply)", "a shortage (excess demand)",
      "neither \u2014 the market is in equilibrium", "it cannot be determined"];
    const correct = above ? 0 : 1;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 1, answer: sh.correctIndex, options: sh.options, prompt: "surplus or shortage" };
  },
  sd_determinant(r) {
    const items = [
      { ans: "Demand increases (shifts right)" }, { ans: "Demand decreases (shifts left)" },
      { ans: "Supply increases (shifts right)" }, { ans: "Supply increases (shifts right)" },
      { ans: "Supply decreases (shifts left)" }, { ans: "Demand increases (shifts right)" },
    ];
    const it = items[Math.floor(r() * items.length)];
    const pool = ["Demand increases (shifts right)", "Demand decreases (shifts left)",
      "Supply increases (shifts right)", "Supply decreases (shifts left)"];
    const correctIdx = pool.indexOf(it.ans);
    const sh = shuffleWithAnswer(r, pool, correctIdx);
    return { kind: "mc", points: 1, answer: sh.correctIndex, options: sh.options, prompt: "determinant" };
  },
  sd_double_shift(r) {
    const scenarios = [
      { det: "quantity rises", amb: "price is ambiguous" },
      { det: "quantity falls", amb: "price is ambiguous" },
      { det: "price rises", amb: "quantity is ambiguous" },
      { det: "price falls", amb: "quantity is ambiguous" },
    ];
    const s = scenarios[Math.floor(r() * scenarios.length)];
    const opts = [
      "Both price and quantity change in determinate directions",
      s.det.charAt(0).toUpperCase() + s.det.slice(1) + ", but " + s.amb,
      "Both price and quantity are ambiguous",
      "Neither price nor quantity changes",
    ];
    const sh = shuffleWithAnswer(r, opts, 1);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "double shift" };
  },
  sd_equilibrium_price_graph(r) {
    const b = pick(r, [1, 2]); const d = pick(r, [1, 2]);
    const qStar = ri(r, 3, 8); const c = ri(r, 1, 4);
    const pStar = c + d * qStar; const a = pStar + b * qStar;
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: pStar, prompt: "equilibrium price graph" };
  },
  opp_cost_basic(r) {
    const wage = ri(r, 12, 25); const hours = ri(r, 2, 5); const ticket = ri(r, 20, 60);
    return { kind: "numeric", points: 1, tolerance: 0.01, answer: ticket + wage * hours, prompt: "opportunity cost" };
  },
  marginal_decision(r) {
    const mb = ri(r, 8, 20); let mc = ri(r, 8, 20);
    while (mc === mb) { mc = ri(r, 8, 20); }
    const opts = ["Yes \u2014 produce the extra unit", "No \u2014 do not produce the extra unit",
      "It doesn't matter either way", "There isn't enough information"];
    const correct = (mb > mc) ? 0 : 1;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 1, answer: sh.correctIndex, options: sh.options, prompt: "marginal decision" };
  },
  ppf_opportunity_cost(r) {
    const k = pick(r, [1, 2]);
    const xmax = ri(r, 8, 11);
    const ymax = k * xmax;
    const x1 = ri(r, 1, 3);
    const x2 = ri(r, 5, 7);
    const y1 = ymax - k * x1;
    const y2 = ymax - k * x2;
    const giveUp = y1 - y2; const gain = x2 - x1;
    return { kind: "numeric", points: 2, tolerance: 0.05, answer: round2(giveUp / gain), prompt: "ppf opportunity cost" };
  },
  positive_normative(r) {
    const statements = [
      { kind: "positive" }, { kind: "normative" }, { kind: "positive" },
      { kind: "normative" }, { kind: "positive" }, { kind: "normative" },
    ];
    const s = statements[Math.floor(r() * statements.length)];
    const opts = ["A positive statement (a claim about what IS)",
      "A normative statement (a claim about what OUGHT to be)"];
    const correct = s.kind === "positive" ? 0 : 1;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 1, answer: sh.correctIndex, options: sh.options, prompt: "positive vs normative" };
  },
  comparative_advantage(r) {
    const pplPoolA = ["Alia", "Farmer", "Country A", "Nadia"];
    const pplPoolB = ["Ben", "Rancher", "Country B", "Omar"];
    const pplA = pplPoolA[Math.floor(r() * pplPoolA.length)];
    let pplB = pplPoolB[Math.floor(r() * pplPoolB.length)];
    while (pplB === pplA) { pplB = pplPoolB[Math.floor(r() * pplPoolB.length)]; }
    const goodsPool = [["wheat", "cloth"], ["corn", "beef"], ["cars", "grain"], ["fish", "rice"]];
    const goods = goodsPool[Math.floor(r() * goodsPool.length)];
    const g1 = goods[0], g2 = goods[1];
    let a1 = ri(r, 4, 10), a2 = ri(r, 4, 10);
    const b1 = ri(r, 4, 10), b2 = ri(r, 4, 10);
    let ocA = a2 / a1; const ocB = b2 / b1;
    let guard = 0;
    while (Math.abs(ocA - ocB) < 1e-9 && guard < 20) {
      a1 = ri(r, 4, 10); a2 = ri(r, 4, 10); ocA = a2 / a1; guard++;
    }
    const caG1 = ocA < ocB ? pplA : pplB;
    const opts = [pplA + " has comparative advantage in " + g1,
      pplB + " has comparative advantage in " + g1,
      "Neither has a comparative advantage",
      "Both have comparative advantage in " + g1];
    const correct = (caG1 === pplA) ? 0 : 1;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "comparative advantage" };
  },
  opp_cost_table(r) {
    const whoPool = ["A worker", "A factory", "Maria", "A farm"];
    const g1Pool = ["shirts", "tables", "phones", "loaves"];
    const g2Pool = ["shoes", "chairs", "cases", "cakes"];
    const who = whoPool[Math.floor(r() * whoPool.length)];
    const g1 = g1Pool[Math.floor(r() * g1Pool.length)];
    const g2 = g2Pool[Math.floor(r() * g2Pool.length)];
    const out1 = ri(r, 6, 12); const out2 = ri(r, 3, 10);
    return { kind: "numeric", points: 2, tolerance: 0.05, answer: round2(out2 / out1), prompt: "opp cost table" };
  },
  elasticity_midpoint(r) {
    const p1 = ri(r, 4, 8); const p2 = p1 + ri(r, 2, 4);
    const q1 = ri(r, 40, 60); const q2 = q1 - ri(r, 8, 20);
    const pctQ = (q2 - q1) / ((q1 + q2) / 2);
    const pctP = (p2 - p1) / ((p1 + p2) / 2);
    return { kind: "numeric", points: 2, tolerance: 0.03, answer: round2(Math.abs(pctQ / pctP)), prompt: "elasticity midpoint" };
  },
  elasticity_classify(r) {
    const e = round2(pick(r, [0.2, 0.4, 0.6, 0.8, 1.2, 1.5, 2.0, 2.5]));
    const opts = ["Elastic (demand responds a lot to price)", "Inelastic (demand responds little to price)",
      "Unit elastic", "Perfectly inelastic"];
    const correct = e > 1 ? 0 : (e < 1 ? 1 : 2);
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 1, answer: sh.correctIndex, options: sh.options, prompt: "elastic vs inelastic" };
  },
  elasticity_revenue(r) {
    const elastic = r() < 0.5; const raise = r() < 0.5;
    const revUp = raise ? !elastic : elastic;
    const opts = ["Total revenue rises", "Total revenue falls",
      "Total revenue is unchanged", "Total revenue could go either way"];
    const correct = revUp ? 0 : 1;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "total revenue test" };
  },
  income_elasticity(r) {
    const val = round2(pick(r, [-1.5, -0.8, -0.4, 0.5, 0.9, 1.4, 2.0]));
    const opts = ["A normal good", "An inferior good", "A luxury (income-elastic normal good)", "A Giffen good"];
    let correct;
    if (val < 0) correct = 1; else if (val > 1) correct = 2; else correct = 0;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 1, answer: sh.correctIndex, options: sh.options, prompt: "income elasticity" };
  },
  ceiling_shortage(r) {
    const b = pick(r, [1, 2]); const d = pick(r, [1, 2]);
    const qStar = ri(r, 5, 8); const c = ri(r, 1, 3);
    const pStar = c + d * qStar; const a = pStar + b * qStar;
    const ceil = pStar - ri(r, 1, Math.max(1, Math.floor(pStar - c - 1)));
    const qd = (a - ceil) / b; const qs = (ceil - c) / d;
    return { kind: "numeric", points: 2, tolerance: 0.1, answer: round2(qd - qs), prompt: "ceiling shortage" };
  },
  floor_surplus(r) {
    const b = pick(r, [1, 2]); const d = pick(r, [1, 2]);
    const qStar = ri(r, 5, 8); const c = ri(r, 1, 3);
    const pStar = c + d * qStar; const a = pStar + b * qStar;
    const floor = pStar + ri(r, 1, 3);
    const qd = (a - floor) / b; const qs = (floor - c) / d;
    return { kind: "numeric", points: 2, tolerance: 0.1, answer: round2(qs - qd), prompt: "floor surplus" };
  },
  tax_quantity(r) {
    const b = pick(r, [1, 2]); const d = pick(r, [1, 2]);
    const qStar = ri(r, 5, 8); const c = ri(r, 1, 3);
    const pStar = c + d * qStar; const a = pStar + b * qStar;
    const tax = ri(r, 2, 5);
    const qt = (a - c - tax) / (b + d);
    return { kind: "numeric", points: 2, tolerance: 0.1, answer: round2(qt), prompt: "tax quantity" };
  },
  tax_incidence(r) {
    const demandInelastic = r() < 0.5;
    const opts = ["Buyers bear more of the tax", "Sellers bear more of the tax",
      "Buyers and sellers bear it equally", "Neither bears any of the tax"];
    const correct = demandInelastic ? 0 : 1;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "tax incidence" };
  },
  welfare_efficiency(r) {
    const opts = ["at the competitive equilibrium quantity", "at a quantity below the equilibrium",
      "at a quantity above the equilibrium", "where consumer surplus is zero"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 1, answer: sh.correctIndex, options: sh.options, prompt: "market efficiency" };
  },
  cs_from_wtp(r) {
    const price = ri(r, 8, 15);
    const wtps: number[] = [];
    const n = ri(r, 4, 5);
    for (let i = 0; i < n; i++) { wtps.push(price + ri(r, -4, 8)); }
    let cs = 0;
    wtps.forEach((w) => { if (w >= price) cs += (w - price); });
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: cs, prompt: "consumer surplus from wtp" };
  },
  ps_from_cost(r) {
    const price = ri(r, 8, 15);
    const costs: number[] = [];
    const n = ri(r, 4, 5);
    for (let i = 0; i < n; i++) { costs.push(price + ri(r, -8, 4)); }
    let ps = 0;
    costs.forEach((c) => { if (c <= price) ps += (price - c); });
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: ps, prompt: "producer surplus from cost" };
  },
  dwl_underproduction(r) {
    const below = r() < 0.5;
    const opts = ["Some units whose value to buyers exceeds their cost go unproduced \u2014 surplus is lost",
      "Some units are produced whose cost exceeds their value to buyers \u2014 surplus is lost",
      "Total surplus is unaffected", "Consumer surplus rises but producer surplus falls by the same amount"];
    const correct = below ? 0 : 1;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "under/overproduction" };
  },
  wtp_concept(r) {
    const opts = ["the maximum a buyer will pay for a good", "the price the buyer actually pays",
      "the seller's cost of production", "the quantity the buyer demands"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 1, answer: sh.correctIndex, options: sh.options, prompt: "willingness to pay" };
  },
  tax_dwl(r) {
    const b = pick(r, [1, 2]); const d = pick(r, [1, 2]);
    const qStar = ri(r, 5, 8); const c = ri(r, 1, 3);
    const pStar = c + d * qStar; const a = pStar + b * qStar;
    const tax = ri(r, 2, 5);
    const qt = (a - c - tax) / (b + d);
    return { kind: "numeric", points: 2, tolerance: 0.2, answer: round2(0.5 * tax * (qStar - qt)), prompt: "tax dwl" };
  },
  tax_revenue(r) {
    const b = pick(r, [1, 2]); const d = pick(r, [1, 2]);
    const qStar = ri(r, 5, 8); const c = ri(r, 1, 3);
    const pStar = c + d * qStar; const a = pStar + b * qStar;
    const tax = ri(r, 2, 5);
    const qt = (a - c - tax) / (b + d);
    return { kind: "numeric", points: 2, tolerance: 0.2, answer: round2(tax * qt), prompt: "tax revenue" };
  },
  dwl_tax_size(r) {
    const factor = pick(r, [2, 3]);
    const opts = ["by a factor of " + (factor * factor) + " (proportional to the square of the tax)",
      "by a factor of " + factor + " (proportional to the tax)",
      "it stays the same", "by a factor of " + (factor + 1)];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "dwl scaling" };
  },
  marginal_cost_calc(r) {
    const q1 = ri(r, 3, 6); const tc1 = ri(r, 40, 80); const mc = ri(r, 6, 18);
    const tc2 = tc1 + mc;
    return { kind: "numeric", points: 1, tolerance: 0.01, answer: mc, prompt: "marginal cost" };
  },
  average_total_cost(r) {
    const q = ri(r, 4, 10); const atc = ri(r, 5, 15);
    const tc = q * atc;
    return { kind: "numeric", points: 1, tolerance: 0.01, answer: atc, prompt: "average total cost" };
  },
  fixed_variable_cost(r) {
    const items = [{ fixed: true }, { fixed: false }, { fixed: false },
      { fixed: true }, { fixed: false }, { fixed: true }];
    const it = pick(r, items as unknown as number[]) as unknown as { fixed: boolean };
    const opts = ["A fixed cost", "A variable cost"];
    const correct = it.fixed ? 0 : 1;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 1, answer: sh.correctIndex, options: sh.options, prompt: "fixed vs variable" };
  },
  mc_atc_relationship(r) {
    const fc = pick(r, [16, 18, 20, 24]);
    const a = pick(r, [2, 3]);
    const b = pick(r, [1, 1.1, 1.2]);
    const opts = ["at the minimum of ATC", "at the maximum of ATC",
      "to the left of ATC's minimum", "MC never crosses ATC"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "mc atc" };
  },
  profit_max_pmc(r) {
    const a = ri(r, 2, 5); const b = pick(r, [1, 2]); const q = ri(r, 3, 8);
    const price = a + b * q;
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: q, prompt: "profit max p=mc" };
  },
  shutdown_decision(r) {
    const price = ri(r, 6, 14); let avc = ri(r, 4, 16);
    while (avc === price) { avc = ri(r, 4, 16); }
    const produce = price >= avc;
    const opts = ["Keep producing in the short run", "Shut down in the short run"];
    const correct = produce ? 0 : 1;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "shutdown" };
  },
  firm_profit_calc(r) {
    const q = ri(r, 4, 9); const price = ri(r, 8, 16); const atc = ri(r, 5, 15);
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: (price - atc) * q, prompt: "firm profit" };
  },
  ch3_ppf_oppcost_graph(r) {
    const k = pick(r, [1, 2, 3]); const xmax = ri(r, 6, 9); const ymax = k * xmax;
    const x1 = ri(r, 1, 2), x2 = ri(r, 4, 6);
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: k, prompt: "ppf oppcost graph" };
  },
  ch3_ppf_point_type(r) {
    const xmax = ri(r, 8, 10), ymax = ri(r, 8, 10);
    const kind = pick(r, [0, 1, 2]);
    const px = ri(r, 3, 5);
    let state;
    if (kind === 0) { ri(r, 2, 3); state = "inside"; }
    else if (kind === 1) { state = "on"; }
    else { ri(r, 2, 3); state = "outside"; }
    const optsByKind = [
      ["Some resources are idle or misallocated \u2014 the economy could make more of both goods",
        "The economy is using all resources efficiently", "This output is impossible to achieve", "The two goods have no opportunity cost"],
      ["Producing more of one good now requires giving up some of the other",
        "The economy is wasting resources", "More of both goods can be produced with no tradeoff", "This point cannot be reached"],
      ["The economy cannot reach this point without more resources or better technology",
        "The economy is producing efficiently here", "Resources are being wasted", "This point is inside the frontier"]
    ];
    const opts = optsByKind[kind];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "ppf point type" };
  },
  ch4_read_eq_quantity(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const qStar = ri(r, 3, 7), c = ri(r, 1, 4);
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: qStar, prompt: "read eq quantity" };
  },
  ch4_shift_graph_effect(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const qStar = ri(r, 4, 6), c = ri(r, 1, 3);
    const pStar = c + d * qStar, a = pStar + b * qStar;
    const which = pick(r, ["demand", "supply"] as unknown as number[]) as unknown as string;
    const shiftBy = pick(r, [2, 3, 4]);
    const pUp = which === "demand"; const qUp = true;
    const opts = ["Equilibrium price and quantity both rise", "Price rises, quantity falls",
      "Price falls, quantity rises", "Price and quantity both fall"];
    const correct = (pUp && qUp) ? 0 : (!pUp && qUp) ? 2 : 1;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "shift graph effect" };
  },
  ch5_steep_flat_graph(r) {
    const steep = r() < 0.5;
    const b = steep ? 3 : 1;
    const a = ri(r, 14, 20);
    const opts = ["relatively inelastic (steep)", "relatively elastic (flat)"];
    const correct = steep ? 0 : 1;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "steep flat" };
  },
  ch5_revenue_box_graph(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const qStar = ri(r, 3, 6), c = ri(r, 1, 3);
    const pStar = c + d * qStar, a = pStar + b * qStar;
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: pStar * qStar, prompt: "revenue box" };
  },
  ch6_tax_buyer_price_graph(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const qStar = ri(r, 5, 8), c = ri(r, 1, 3);
    const pStar = c + d * qStar, a = pStar + b * qStar;
    const tax = ri(r, 2, 5);
    const qt = (a - c - tax) / (b + d);
    const pb = a - b * qt;
    return { kind: "numeric", points: 2, tolerance: 0.1, answer: round2(pb), prompt: "tax buyer price" };
  },
  ch6_floor_surplus_graph2(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const qStar = ri(r, 5, 8), c = ri(r, 1, 3);
    const pStar = c + d * qStar, a = pStar + b * qStar;
    const floor = pStar + ri(r, 2, 4);
    const qd = (a - floor) / b, qs = (floor - c) / d;
    return { kind: "numeric", points: 2, tolerance: 0.1, answer: round2(qs - qd), prompt: "floor surplus" };
  },
  ch7_cs_area_graph(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const qStar = ri(r, 3, 7), c = ri(r, 1, 4);
    const pStar = c + d * qStar, a = pStar + b * qStar;
    return { kind: "numeric", points: 2, tolerance: 0.5, answer: round2(0.5 * qStar * (a - pStar)), prompt: "cs area" };
  },
  ch7_total_surplus_graph(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const qStar = ri(r, 4, 7), c = ri(r, 1, 4);
    const pStar = c + d * qStar, a = pStar + b * qStar;
    const qCap = qStar - ri(r, 1, 2);
    const tsCap = (a - c) * qCap - 0.5 * (b + d) * qCap * qCap;
    return { kind: "numeric", points: 3, tolerance: 0.2, answer: round2(tsCap), prompt: "total surplus quota" };
  },
  ch8_dwl_area_graph(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const qStar = ri(r, 5, 8), c = ri(r, 1, 3);
    const pStar = c + d * qStar, a = pStar + b * qStar;
    const tax = ri(r, 2, 5);
    const qt = (a - c - tax) / (b + d);
    return { kind: "numeric", points: 2, tolerance: 0.2, answer: round2(0.5 * tax * (qStar - qt)), prompt: "dwl area" };
  },
  ch8_dwl_compare_graph(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const qStar = ri(r, 5, 7), c = ri(r, 1, 3);
    const pStar = c + d * qStar, a = pStar + b * qStar;
    const tax = 4;
    const opts = ["when supply and demand are more elastic (flatter)",
      "when supply and demand are more inelastic (steeper)",
      "the deadweight loss is the same regardless of elasticity", "only when the tax is small"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "dwl compare" };
  },
  ch9_efficient_scale_graph(r) {
    const fc = pick(r, [18, 20, 24]); const a = pick(r, [10, 11]);
    const b = pick(r, [2.0, 2.2]); const c = pick(r, [0.16, 0.18, 0.2]);
    const opts = ["at the minimum point of the ATC curve (where MC crosses ATC)",
      "at the minimum point of the MC curve", "where AVC equals fixed cost", "at the largest possible quantity"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "efficient scale" };
  },
  ch9_identify_curve_graph(r) {
    const q = ri(r, 4, 8);
    const avc = ri(r, 6, 12);
    const afc = ri(r, 3, 8);
    const atc = avc + afc;
    const tfc = afc * q;
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: tfc, prompt: "total fixed cost" };
  },
  ch10_profit_max_graph(r) {
    const price = ri(r, 12, 20);
    const opts = ["where the price line crosses the marginal-cost curve (P = MC)",
      "where the price line crosses the ATC curve", "at the minimum of ATC",
      "where price crosses the AVC curve"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "profit max graph" };
  },
  ch10_profit_loss_graph(r) {
    const profit = r() < 0.5;
    const price = profit ? ri(r, 12, 18) : ri(r, 4, 6);
    const opts = ["earning a profit (price above average total cost at q*)",
      "incurring a loss (price below average total cost at q*)",
      "earning exactly zero profit", "shutting down immediately"];
    const correct = profit ? 0 : 1;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "profit loss" };
  },
  ch3_ppf_slope_oppcost(r) {
    const k = pick(r, [1, 2, 3]); const xmax = ri(r, 6, 8); const ymax = k * xmax;
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: k, prompt: "ppf slope oppcost" };
  },
  ch3_ppf_efficient_point(r) {
    const xmax = ri(r, 9, 10), ymax = ri(r, 9, 10);
    const opts = ["The opportunity cost of producing more X rises as the economy moves from A toward B",
      "The opportunity cost of X is constant along the whole frontier",
      "The opportunity cost of producing more X falls as the economy moves from A toward B",
      "Producing more X has no opportunity cost"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 3, answer: sh.correctIndex, options: sh.options, prompt: "ppf efficient point" };
  },
  ch4_read_eq_price(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const qStar = ri(r, 3, 7), c = ri(r, 1, 4);
    const pStar = c + d * qStar, a = pStar + b * qStar;
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: pStar, prompt: "read eq price" };
  },
  ch5_linear_elasticity_graph(r) {
    const a = ri(r, 14, 20);
    const opts = ["more elastic near the top (high price) and less elastic near the bottom",
      "constant everywhere along the curve", "more elastic near the bottom (low price)",
      "always perfectly inelastic"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "linear elasticity" };
  },
  ch5_compare_slopes_graph(r) {
    const flat = r() < 0.5;
    const b = flat ? 1 : 3;
    const a = ri(r, 12, 18);
    const opts = ["a flatter demand curve is more elastic", "a steeper demand curve is more elastic",
      "slope has nothing to do with elasticity", "both curves have the same elasticity everywhere"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "compare slopes" };
  },
  ch7_ps_area_graph(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const qStar = ri(r, 3, 7), c = ri(r, 1, 4);
    const pStar = c + d * qStar, a = pStar + b * qStar;
    return { kind: "numeric", points: 2, tolerance: 0.5, answer: round2(0.5 * qStar * (pStar - c)), prompt: "ps area" };
  },
  ch8_revenue_area_graph(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const qStar = ri(r, 5, 8), c = ri(r, 1, 3);
    const pStar = c + d * qStar, a = pStar + b * qStar;
    const tax = ri(r, 2, 5);
    const qt = (a - c - tax) / (b + d);
    return { kind: "numeric", points: 2, tolerance: 0.2, answer: round2(tax * qt), prompt: "revenue area" };
  },
  ch9_mc_crosses_atc_graph(r) {
    const fc = pick(r, [18, 20, 24]);
    const opts = ["at the minimum of the ATC curve", "at the maximum of the ATC curve",
      "where ATC meets the vertical axis", "where MC is at its own minimum"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "mc crosses atc" };
  },
  ch10_shutdown_graph(r) {
    const shut = r() < 0.5;
    const price = shut ? 2 : ri(r, 8, 14);
    const opts = ["keep producing \u2014 price is at or above minimum AVC", "shut down \u2014 price is below minimum AVC"];
    const correct = shut ? 1 : 0;
    const sh = shuffleWithAnswer(r, opts, correct);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "shutdown graph" };
  },
  ch3_ppf_tradeoff_graph(r) {
    const k = pick(r, [1, 2]); const xmax = ri(r, 7, 9); const ymax = k * xmax;
    const x1 = ri(r, 1, 2), x2 = x1 + ri(r, 2, 3);
    const y1 = ymax - k * x1, y2 = ymax - k * x2;
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: y1 - y2, prompt: "ppf tradeoff" };
  },
  ch5_revenue_interpret_graph(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const qStar = ri(r, 3, 6), c = ri(r, 1, 3);
    const pStar = c + d * qStar, a = pStar + b * qStar;
    const opts = ["the area of the rectangle equals price times quantity (total revenue)",
      "the area equals consumer surplus", "the area equals the deadweight loss",
      "the area equals producer surplus only"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "revenue interpret" };
  },
  ch9_avc_below_atc_graph(r) {
    const fc = pick(r, [18, 20, 24]);
    const opts = ["the vertical gap between ATC and AVC is average fixed cost, which shrinks as output rises",
      "ATC and AVC are always equal", "AVC lies above ATC", "the gap between them grows without limit"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "avc below atc" };
  },
  ch10_zero_profit_graph(r) {
    const opts = ["price equals the minimum of ATC, so economic profit is zero",
      "price is above ATC, so there is a profit", "price is below AVC, so the firm shuts down",
      "the firm earns a large profit"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "zero profit" };
  },
  ch10_firm_demand_graph(r) {
    const price = ri(r, 10, 16);
    const opts = ["a horizontal line at the market price (the firm is a price taker)",
      "a downward-sloping curve", "the same as the ATC curve", "vertical at the efficient scale"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "firm demand" };
  },
  ch11_monopoly_quantity(r) {
    const b = pick(r, [1, 2]);
    const mc0 = ri(r, 2, 5);
    const qm = ri(r, 3, 7);
    const a = mc0 + 2 * b * qm;
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: qm, prompt: "monopoly quantity" };
  },
  ch11_monopoly_price(r) {
    const b = pick(r, [1, 2]);
    const mc0 = ri(r, 2, 5);
    const qm = ri(r, 3, 6);
    const a = mc0 + 2 * b * qm;
    const pm = a - b * qm;
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: pm, prompt: "monopoly price" };
  },
  ch11_monopoly_dwl(r) {
    const b = pick(r, [1, 2]);
    const mc0 = ri(r, 2, 4);
    const qm = ri(r, 3, 5);
    const a = mc0 + 2 * b * qm;
    const pm = a - b * qm;
    const qc = (a - mc0) / b;
    const dwl = 0.5 * (qc - qm) * (pm - mc0);
    return { kind: "numeric", points: 3, tolerance: 0.2, answer: round2(dwl), prompt: "monopoly dwl" };
  },
  ch11_monopoly_profit(r) {
    const b = pick(r, [1, 2]);
    const mc0 = ri(r, 2, 4);
    const qm = ri(r, 4, 6);
    const a = mc0 + 2 * b * qm;
    const pm = a - b * qm;
    const atc = ri(r, mc0, pm - 1);
    const profit = (pm - atc) * qm;
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: profit, prompt: "monopoly profit" };
  },
  ch11_mr_below_demand(r) {
    const b = pick(r, [1, 2]);
    const mc0 = ri(r, 2, 5);
    const qm = ri(r, 3, 6);
    const a = mc0 + 2 * b * qm;
    const opts = ["To sell one more unit the monopolist must lower the price on ALL units, so marginal revenue is less than the price",
      "The monopolist can sell extra units without lowering the price",
      "Marginal revenue equals price for a monopoly, just like perfect competition",
      "Marginal revenue is above the demand curve"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 3, answer: sh.correctIndex, options: sh.options, prompt: "mr below demand" };
  },
  ch12_lr_zero_profit(r) {
    const b = pick(r, [1, 2]);
    const mc0 = ri(r, 2, 4);
    const qm = ri(r, 3, 6);
    const a = mc0 + 2 * b * qm;
    const pm = a - b * qm;
    const opts = ["Price equals average total cost, so economic profit is zero \u2014 the long-run outcome after entry",
      "Price is far above ATC, so the firm earns large long-run profits",
      "The firm produces at the minimum of ATC (efficient scale)",
      "Marginal revenue equals price"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 3, answer: sh.correctIndex, options: sh.options, prompt: "lr zero profit" };
  },
  ch12_markup(r) {
    const b = pick(r, [1, 2]);
    const mc0 = ri(r, 3, 6);
    const qm = ri(r, 3, 6);
    const a = mc0 + 2 * b * qm;
    const pm = a - b * qm;
    const markup = pm - mc0;
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: markup, prompt: "markup" };
  },
  ch12_price_vs_mc_graph(r) {
    const b = pick(r, [1, 2]); const mc0 = ri(r, 3, 6); const qm = ri(r, 3, 6);
    const a = mc0 + 2 * b * qm;
    const opts = ["Price exceeds marginal cost, so the outcome is not efficient (some valued units go unsold)",
      "Price equals marginal cost, so the outcome is efficient",
      "Marginal revenue exceeds price", "Price is below marginal cost"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 3, answer: sh.correctIndex, options: sh.options, prompt: "price vs mc" };
  },
  ch12_excess_capacity_graph(r) {
    const b = pick(r, [1, 2]); const mc0 = ri(r, 3, 5); const qm = ri(r, 3, 5);
    const a = mc0 + 2 * b * qm; const pm = a - b * qm;
    const opts = ["It produces less than the efficient scale \u2014 it has excess capacity",
      "It produces exactly at minimum ATC", "It produces more than the efficient scale",
      "It produces where price equals marginal cost"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 3, answer: sh.correctIndex, options: sh.options, prompt: "excess capacity" };
  },
  ch14_labor_eq_wage(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const Lstar = ri(r, 3, 7), c = ri(r, 2, 5);
    const wStar = c + d * Lstar, a = wStar + b * Lstar;
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: wStar, prompt: "labor eq wage" };
  },
  ch14_labor_supply_shift(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const Lstar = ri(r, 4, 6), c = ri(r, 2, 4);
    const wStar = c + d * Lstar, a = wStar + b * Lstar;
    const opts = ["The wage falls and the quantity of labor employed rises",
      "The wage rises and employment falls", "Both wage and employment rise",
      "Both wage and employment fall"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 3, answer: sh.correctIndex, options: sh.options, prompt: "labor supply shift" };
  },
  ch14_labor_demand_shift_graph(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const Lstar = ri(r, 4, 6), c = ri(r, 2, 4);
    const wStar = c + d * Lstar, a = wStar + b * Lstar;
    const opts = ["Both the equilibrium wage and employment rise",
      "The wage falls and employment falls", "The wage rises but employment falls",
      "Nothing changes"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 3, answer: sh.correctIndex, options: sh.options, prompt: "labor demand shift" };
  },
  ch14_vmpl_graph(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const Lstar = ri(r, 3, 6), c = ri(r, 2, 5);
    const wStar = c + d * Lstar, a = wStar + b * Lstar;
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: Lstar, prompt: "vmpl employment" };
  },
  ch15_neg_externality_q(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const c = ri(r, 1, 3);
    const qMkt = ri(r, 6, 9);
    const a = c + (b + d) * qMkt;
    const e = ri(r, 2, 4);
    const qOpt = (a - c - e) / (b + d);
    return { kind: "numeric", points: 3, tolerance: 0.1, answer: round2(qOpt), prompt: "neg externality q" };
  },
  ch15_pigovian_tax(r) {
    const e = ri(r, 2, 6);
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const c = ri(r, 1, 3);
    const qMkt = ri(r, 6, 9);
    const a = c + (b + d) * qMkt;
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: e, prompt: "pigovian tax" };
  },
  ch15_externality_type(r) {
    const negative = r() < 0.5;
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const c = ri(r, 1, 3);
    const qMkt = ri(r, 5, 8);
    const a = c + (b + d) * qMkt;
    const opts = negative ?
      ["The market OVERproduces relative to the social optimum; a tax can correct it",
       "The market UNDERproduces; a subsidy can correct it",
       "The market produces the efficient quantity", "Externalities have no effect on efficiency"] :
      ["The market UNDERproduces relative to the social optimum; a subsidy can correct it",
       "The market OVERproduces; a tax can correct it",
       "The market produces the efficient quantity", "Externalities have no effect on efficiency"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 3, answer: sh.correctIndex, options: sh.options, prompt: "externality type" };
  },
  ch15_external_cost_total(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const c = ri(r, 1, 3);
    const qMkt = ri(r, 5, 9);
    const a = c + (b + d) * qMkt;
    const e = ri(r, 2, 4);
    const totalExt = e * qMkt;
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: totalExt, prompt: "external cost total" };
  },
  ch15_externality_dwl(r) {
    const b = pick(r, [1, 2]), d = pick(r, [1, 2]);
    const c = ri(r, 1, 3);
    const qMkt = ri(r, 6, 9);
    const a = c + (b + d) * qMkt;
    const e = ri(r, 2, 4);
    const qOpt = (a - c - e) / (b + d);
    const dwl = 0.5 * e * (qMkt - qOpt);
    return { kind: "numeric", points: 3, tolerance: 0.2, answer: round2(dwl), prompt: "externality dwl" };
  },
  ch13_pd_nash(r) {
    const R = ri(r, 40, 55);
    const P = ri(r, 20, R - 10);
    const T = R + ri(r, 8, 15);
    const S = P - ri(r, 8, 15);
    const opts = ["Both firms choose High output (" + P + ", " + P + ")",
      "Both firms choose Low output (" + R + ", " + R + ")",
      "Firm A High, Firm B Low (" + T + ", " + S + ")",
      "There is no Nash equilibrium"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 3, answer: sh.correctIndex, options: sh.options, prompt: "pd nash" };
  },
  ch13_pd_joint(r) {
    const R = ri(r, 40, 55);
    const P = ri(r, 20, R - 10);
    const T = R + ri(r, 8, 15);
    const S = P - ri(r, 8, 15);
    const bothLow = R + R, bothHigh = P + P, mixed = T + S;
    const opts = ["Both choose Low output \u2014 joint profit " + bothLow + " (but it is not a Nash equilibrium)",
      "Both choose High output \u2014 joint profit " + bothHigh,
      "One High, one Low \u2014 joint profit " + mixed,
      "Joint profit is the same in every cell"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 3, answer: sh.correctIndex, options: sh.options, prompt: "pd joint" };
  },
  ch13_pd_dominant(r) {
    const R = ri(r, 40, 55);
    const P = ri(r, 20, R - 10);
    const T = R + ri(r, 8, 15);
    const S = P - ri(r, 8, 15);
    const opts = ["High output \u2014 it yields a higher payoff no matter what the rival does",
      "Low output \u2014 it yields a higher payoff no matter what the rival does",
      "It depends entirely on what the rival does (no dominant strategy)",
      "Neither firm has any profitable strategy"];
    const sh = shuffleWithAnswer(r, opts, 0);
    return { kind: "mc", points: 3, answer: sh.correctIndex, options: sh.options, prompt: "pd dominant" };
  },
  ch13_pd_temptation(r) {
    const R = ri(r, 40, 55);
    const P = ri(r, 20, R - 10);
    const T = R + ri(r, 8, 15);
    const S = P - ri(r, 8, 15);
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: T, prompt: "pd temptation" };
  },
  ch13_pd_deviation_gain(r) {
    const R = ri(r, 40, 55);
    const P = ri(r, 20, R - 10);
    const T = R + ri(r, 8, 15);
    const S = P - ri(r, 8, 15);
    const gain = T - R;
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: gain, prompt: "pd deviation gain" };
  },
  // ==== international trade (ch6/ch7) — added 2026-09 ========================
  // Hand-port of the 12 trade generators in im-generators.js. The RNG call
  // ORDER must match that file exactly or the same seed yields different
  // parameters and the server grades a question the student never saw.
  // Unit slopes keep every value an integer: demand P = a - Q, supply P = c + Q,
  // autarky m = (a+c)/2, imports = 2(m-p), tariff DWL = t^2, quota price = m - Qbar/2.
  ch6_trade_direction(r) {
    const m = ri(r, 9, 13); const c = ri(r, 2, 5); const a = 2 * m - c;
    const drop = ri(r, 2, 4); const pwBase = m - drop;
    const above = [true, false][Math.floor(r() * 2)];
    const pw = above ? (m + ri(r, 1, 3)) : pwBase;   // ri ONLY evaluated when above
    const opts = [
      "It imports, because the world price is below its autarky price",
      "It exports, because the world price is above its autarky price",
      "It imports, because the world price is above its autarky price",
      "It neither imports nor exports, because domestic supply still equals domestic demand",
    ];
    const sh = shuffleWithAnswer(r, opts, above ? 1 : 0);
    return { kind: "mc", points: 1, answer: sh.correctIndex, options: sh.options, prompt: "trade direction" };
  },
  ch6_trade_imports_graph(r) {
    const m = ri(r, 9, 13); const c = ri(r, 2, 5); const a = 2 * m - c;
    const drop = ri(r, 2, 4); const pw = m - drop;
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: (a - pw) - (pw - c), prompt: "imports at world price" };
  },
  ch6_tariff_price(r) {
    const m = ri(r, 9, 13); const c = ri(r, 2, 5); const a = 2 * m - c;
    const drop = ri(r, 2, 4); const pw = m - drop;
    const t = ri(r, 1, 2);
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: pw + t, prompt: "tariff price" };
  },
  ch6_tariff_revenue_graph(r) {
    const m = ri(r, 9, 13); const c = ri(r, 2, 5); const a = 2 * m - c;
    const drop = ri(r, 2, 4); const pw = m - drop;
    const t = ri(r, 1, 2); const pd = pw + t;
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: t * 2 * (m - pd), prompt: "tariff revenue" };
  },
  ch6_tariff_dwl_graph(r) {
    const m = ri(r, 9, 13); const c = ri(r, 2, 5); const a = 2 * m - c;
    const drop = ri(r, 2, 4); const pw = m - drop;
    const t = ri(r, 1, 3);
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: t * t, prompt: "tariff deadweight loss" };
  },
  ch6_quota_price_graph(r) {
    const m = ri(r, 9, 13); const c = ri(r, 2, 5); const a = 2 * m - c;
    const drop = ri(r, 2, 4); const pw = m - drop;
    const free = 2 * (m - pw);
    let qbar = free - 2 * ri(r, 1, 2);
    if (qbar < 2) qbar = 2;
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: m - qbar / 2, prompt: "quota price" };
  },
  ch6_quota_vs_tariff(r) {
    const pool = [
      ["The same domestic price and quantities, but the transfer becomes quota rents instead of government revenue",
       "A lower domestic price, because quantity rather than price is restricted",
       "A larger deadweight loss, because no revenue is collected",
       "A smaller volume of imports than the tariff allows"],
      ["Loses the transfer entirely, because the rents are earned abroad",
       "Gains, because its consumers avoid paying a tax",
       "Is unaffected, since the deadweight loss is the same either way",
       "Collects the rents anyway, through customs"],
      ["The treasury recovers the quota rents, making the quota equivalent to a tariff",
       "The domestic price returns to the world price",
       "The deadweight loss disappears",
       "Domestic producers lose their protection"],
      ["It is the same under both, because it depends on the distorted quantities, not on who receives the transfer",
       "It is larger under the tariff, because a tax is collected",
       "It is larger under the quota, because the rents leave the country",
       "It is zero under the quota, because no tax is levied"],
    ];
    const it = pool[Math.floor(r() * pool.length)];
    const sh = shuffleWithAnswer(r, it, 0);
    return { kind: "mc", points: 3, answer: sh.correctIndex, options: sh.options, prompt: "quota rents vs tariff revenue" };
  },
  ch6_tariff_output_graph(r) {
    const m = ri(r, 9, 13); const c = ri(r, 2, 5); const a = 2 * m - c;
    const drop = ri(r, 2, 4); const pw = m - drop;
    const t = ri(r, 1, 2);
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: (pw + t) - c, prompt: "domestic output under tariff" };
  },
  ch7_gains_from_trade_graph(r) {
    const m = ri(r, 9, 13); const c = ri(r, 2, 5); const a = 2 * m - c;
    const drop = ri(r, 2, 4); const pw = m - drop;
    const imp = 2 * (m - pw);
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: 0.5 * imp * (m - pw), prompt: "gains from trade" };
  },
  ch7_tariff_cs_loss(r) {
    const m = ri(r, 9, 13); const c = ri(r, 2, 5); const a = 2 * m - c;
    const drop = ri(r, 2, 4); const pw = m - drop;
    const t = ri(r, 1, 2); const pd = pw + t;
    const csFree = 0.5 * (a - pw) * (a - pw);
    const csTar = 0.5 * (a - pd) * (a - pd);
    return { kind: "numeric", points: 3, tolerance: 0.05, answer: round2(csFree - csTar), prompt: "tariff CS loss" };
  },
  ch7_tariff_total_surplus(r) {
    const m = ri(r, 9, 13); const c = ri(r, 2, 5); const a = 2 * m - c;
    const drop = ri(r, 2, 4); const pw = m - drop;
    const t = ri(r, 1, 2); const pd = pw + t;
    const cs = 0.5 * (a - pd) * (a - pd);
    const ps = 0.5 * (pd - c) * (pd - c);
    const rev = t * 2 * (m - pd);
    return { kind: "numeric", points: 3, tolerance: 0.05, answer: round2(cs + ps + rev), prompt: "total surplus with tariff" };
  },
  ch7_quota_foreign_rents(r) {
    const m = ri(r, 9, 13); const c = ri(r, 2, 5); const a = 2 * m - c;
    const drop = ri(r, 2, 4); const pw = m - drop;
    const t = ri(r, 1, 2); const pd = pw + t;
    const rev = t * 2 * (m - pd);
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: t * t + rev, prompt: "quota with foreign rents" };
  },
  // ===== Chapter 8 (textbook curriculum) — Consumer Choice. Mirror of the cc8_ generators in im-generators.js =====
  cc8_budget_intercept(r) {
    const px = pk(r, [2, 3, 4, 5]); const py = pk(r, [2, 3, 4, 6]);
    const maxX = ri(r, 4, 12); const inc = px * maxX;
    let askX = r() < 0.5;
    let ans = askX ? maxX : inc / py;
    if (!askX && Math.abs(ans - Math.round(ans)) > 1e-9) { ans = maxX; askX = true; }
    return { kind: "numeric", points: 1, tolerance: 0.01, answer: ans, prompt: "budget intercept" };
  },
  cc8_budget_slope(r) {
    const pair = pk(r, [[4, 2], [6, 2], [6, 3], [8, 4], [9, 3], [3, 6], [2, 4], [10, 4]]);
    ri(r, 2, 4);
    return { kind: "numeric", points: 1, tolerance: 0.01, answer: pair[0] / pair[1], prompt: "budget slope" };
  },
  cc8_budget_affordable(r) {
    const px = pk(r, [2, 3, 4]); const py = pk(r, [1, 2, 5]); const inc = pk(r, [30, 40, 60]);
    const kind = ri(r, 0, 2);
    const x = ri(r, 1, Math.floor(inc / px) - 1);
    const rest = inc - px * x;
    let y = Math.floor(rest / py);
    if (kind === 0) { y = Math.max(0, y - ri(r, 1, 3)); }
    if (kind === 2) { y = y + ri(r, 1, 3); }
    const cost = px * x + py * y;
    const correct = cost < inc ? 0 : (cost === inc ? 1 : 2);
    const sh = shuffleWithAnswer(r, ["a", "b", "c", "d"], correct);
    return { kind: "mc", points: 1, answer: sh.correctIndex, options: sh.options, prompt: "affordable bundle" };
  },
  cc8_budget_shift(r) {
    const c = pk(r, [0, 1, 2, 3, 4]);
    const sh = shuffleWithAnswer(r, ["a", "b", "c", "d", "e"], c);
    return { kind: "mc", points: 1, answer: sh.correctIndex, options: sh.options, prompt: "budget line shift" };
  },
  cc8_budget_graph(r) {
    const maxX = pk(r, [4, 5, 6, 8, 10]); const maxY = pk(r, [4, 6, 8, 12]);
    let inc = pk(r, [24, 40, 48, 60, 120]);
    while ((inc % maxX) || (inc % maxY)) { inc += 2; }
    const askX = r() < 0.5;
    return { kind: "numeric", points: 2, tolerance: 0.01, answer: askX ? inc / maxX : inc / maxY, prompt: "budget line graph" };
  },
  cc8_mu_from_tu(r) {
    const mu1 = ri(r, 24, 36); const drop = ri(r, 3, 5);
    const tu: number[] = []; let t = 0;
    for (let k = 0; k < 5; k++) { t += mu1 - k * drop; tu.push(t); }
    const n = ri(r, 2, 5);
    return { kind: "numeric", points: 1, tolerance: 0.01, answer: tu[n - 1] - tu[n - 2], prompt: "marginal utility" };
  },
  cc8_mu_per_dollar(r) {
    pk(r, [2, 3, 4, 5]); const per = ri(r, 3, 9);
    return { kind: "numeric", points: 1, tolerance: 0.01, answer: per, prompt: "utility per dollar" };
  },
  cc8_equimarginal_shift(r) {
    pk(r, [2, 3, 4]); pk(r, [1, 2, 5]);
    const a = ri(r, 3, 8); let b = ri(r, 3, 8);
    if (r() < 0.25) { b = a; }
    const correct = a > b ? 0 : (a < b ? 1 : 2);
    const sh = shuffleWithAnswer(r, ["a", "b", "c", "d"], correct);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "equimarginal rule" };
  },
  cc8_optimal_bundle(r) {
    pk(r, [1, 2, 3]); pk(r, [2, 3, 4]);
    const xs = ri(r, 2, 4); const ys = ri(r, 2, 4);
    ri(r, 4, 6);
    const askX = r() < 0.5;
    return { kind: "numeric", points: 3, tolerance: 0.01, answer: askX ? xs : ys, prompt: "optimal bundle" };
  },
  cc8_mrs_value(r) {
    pk(r, [2, 3, 4, 5]); const ratio = pk(r, [1.5, 2, 3, 4]);
    return { kind: "numeric", points: 1, tolerance: 0.01, answer: ratio, prompt: "MRS" };
  },
  cc8_tangency_check(r) {
    const mrs = pk(r, [1, 2, 3, 4]); const pr = pk(r, [1, 2, 3, 4]); pk(r, [2, 3, 5]);
    const correct = mrs > pr ? 0 : (mrs < pr ? 1 : 2);
    const sh = shuffleWithAnswer(r, ["a", "b", "c", "d"], correct);
    return { kind: "mc", points: 2, answer: sh.correctIndex, options: sh.options, prompt: "tangency" };
  },
  cc8_effects_direction(r) {
    r(); pk(r, [0, 1, 2, 3]);
    const sh = shuffleWithAnswer(r, ["a", "b", "c", "d"], 0);
    return { kind: "mc", points: 1, answer: sh.correctIndex, options: sh.options, prompt: "substitution and income effects" };
  },
};

// static items (answers live here server-side; mirror of im-generators STATIC)
const STATIC: Record<string, Built> = {
  ch4_law_demand_mc: { kind: "mc", points: 1, answer: 0, prompt: "ch4_law_demand_mc", options: [] },
  ch4_change_qd_vs_d: { kind: "mc", points: 1, answer: 0, prompt: "ch4_change_qd_vs_d", options: [] },
  ch4_written_shortage: { kind: "short", points: 3, answer: null, prompt: "ch4_written_shortage" },
  ch4_ceteris_paribus: { kind: "mc", points: 1, answer: 0, prompt: "ch4_ceteris_paribus", options: [] },
  ch4_normal_inferior: { kind: "mc", points: 1, answer: 0, prompt: "ch4_normal_inferior", options: [] },
  ch4_written_shift_vs_move: { kind: "short", points: 3, answer: null, prompt: "ch4_written_shift_vs_move" },
  ch1_opportunity_cost_def: { kind: "mc", points: 1, answer: 0, prompt: "ch1_opportunity_cost_def", options: [] },
  ch1_incentives: { kind: "mc", points: 1, answer: 0, prompt: "ch1_incentives", options: [] },
  ch1_written_tradeoff: { kind: "short", points: 3, answer: null, prompt: "ch1_written_tradeoff" },
  ch1_scarcity: { kind: "mc", points: 1, answer: 0, prompt: "ch1_scarcity", options: [] },
  ch1_efficiency_equity: { kind: "mc", points: 1, answer: 0, prompt: "ch1_efficiency_equity", options: [] },
  ch1_rational_margin: { kind: "mc", points: 1, answer: 0, prompt: "ch1_rational_margin", options: [] },
  ch1_sunk_cost: { kind: "mc", points: 1, answer: 0, prompt: "ch1_sunk_cost", options: [] },
  ch1_invisible_hand: { kind: "mc", points: 1, answer: 0, prompt: "ch1_invisible_hand", options: [] },
  ch1_market_failure: { kind: "mc", points: 1, answer: 0, prompt: "ch1_market_failure", options: [] },
  ch1_productivity: { kind: "mc", points: 1, answer: 0, prompt: "ch1_productivity", options: [] },
  ch1_inflation_money: { kind: "mc", points: 1, answer: 0, prompt: "ch1_inflation_money", options: [] },
  ch1_phillips_tradeoff: { kind: "mc", points: 1, answer: 0, prompt: "ch1_phillips_tradeoff", options: [] },
  ch1_gains_trade_principle: { kind: "mc", points: 1, answer: 0, prompt: "ch1_gains_trade_principle", options: [] },
  ch1_opp_cost_college: { kind: "numeric", points: 2, tolerance: 0.01, answer: 32000, prompt: "ch1_opp_cost_college" },
  ch1_incentive_unintended: { kind: "mc", points: 2, answer: 0, prompt: "ch1_incentive_unintended", options: [] },
  ch1_role_of_prices: { kind: "mc", points: 1, answer: 0, prompt: "ch1_role_of_prices", options: [] },
  ch1_written_incentive_policy: { kind: "short", points: 3, answer: null, prompt: "ch1_written_incentive_policy" },
  ch1_written_efficiency_equity: { kind: "short", points: 3, answer: null, prompt: "ch1_written_efficiency_equity" },
  ch1_specialization: { kind: "mc", points: 1, answer: 0, prompt: "ch1_specialization", options: [] },
  ch1_central_planning: { kind: "mc", points: 1, answer: 0, prompt: "ch1_central_planning", options: [] },
  ch1_govt_property_rights: { kind: "mc", points: 1, answer: 0, prompt: "ch1_govt_property_rights", options: [] },
  ch1_marginal_benefit_water: { kind: "mc", points: 2, answer: 0, prompt: "ch1_marginal_benefit_water", options: [] },
  ch2_ppf_concept: { kind: "mc", points: 1, answer: 0, prompt: "ch2_ppf_concept", options: [] },
  ch2_micro_macro: { kind: "mc", points: 1, answer: 0, prompt: "ch2_micro_macro", options: [] },
  ch3_absolute_vs_comparative: { kind: "mc", points: 1, answer: 0, prompt: "ch3_absolute_vs_comparative", options: [] },
  ch3_written_gains_trade: { kind: "short", points: 3, answer: null, prompt: "ch3_written_gains_trade" },
  ch5_elastic_determinants: { kind: "mc", points: 1, answer: 0, prompt: "ch5_elastic_determinants", options: [] },
  ch5_written_revenue: { kind: "short", points: 3, answer: null, prompt: "ch5_written_revenue" },
  ch6_ceiling_concept: { kind: "mc", points: 1, answer: 0, prompt: "ch6_ceiling_concept", options: [] },
  ch6_tax_wedge: { kind: "mc", points: 1, answer: 0, prompt: "ch6_tax_wedge", options: [] },
  ch7_consumer_surplus_def: { kind: "mc", points: 1, answer: 0, prompt: "ch7_consumer_surplus_def", options: [] },
  ch7_written_efficiency: { kind: "short", points: 3, answer: null, prompt: "ch7_written_efficiency" },
  ch7_written_surplus_meaning: { kind: "short", points: 3, answer: null, prompt: "ch7_written_surplus_meaning" },
  ch8_dwl_concept: { kind: "mc", points: 1, answer: 0, prompt: "ch8_dwl_concept", options: [] },
  ch8_written_tax_tradeoff: { kind: "short", points: 3, answer: null, prompt: "ch8_written_tax_tradeoff" },
  ch9_economies_scale: { kind: "mc", points: 1, answer: 0, prompt: "ch9_economies_scale", options: [] },
  ch9_written_mc_atc: { kind: "short", points: 3, answer: null, prompt: "ch9_written_mc_atc" },
  ch10_pmc_rule: { kind: "mc", points: 1, answer: 0, prompt: "ch10_pmc_rule", options: [] },
  ch10_written_shutdown: { kind: "short", points: 3, answer: null, prompt: "ch10_written_shutdown" },
  ch2_circular_flow: { kind: "mc", points: 1, answer: 0, prompt: "ch2_circular_flow", options: [] },
  ch2_model_assumptions: { kind: "mc", points: 1, answer: 0, prompt: "ch2_model_assumptions", options: [] },
  ch2_economist_scientist: { kind: "mc", points: 1, answer: 0, prompt: "ch2_economist_scientist", options: [] },
  ch2_ppf_efficiency: { kind: "mc", points: 1, answer: 0, prompt: "ch2_ppf_efficiency", options: [] },
  ch2_ppf_growth: { kind: "mc", points: 1, answer: 0, prompt: "ch2_ppf_growth", options: [] },
  ch2_ppf_opportunity_bowed: { kind: "mc", points: 2, answer: 0, prompt: "ch2_ppf_opportunity_bowed", options: [] },
  ch2_micro_macro_2: { kind: "mc", points: 1, answer: 0, prompt: "ch2_micro_macro_2", options: [] },
  ch2_positive_normative_2: { kind: "mc", points: 1, answer: 0, prompt: "ch2_positive_normative_2", options: [] },
  ch2_economists_disagree: { kind: "mc", points: 1, answer: 0, prompt: "ch2_economists_disagree", options: [] },
  ch2_ceteris_paribus_model: { kind: "mc", points: 1, answer: 0, prompt: "ch2_ceteris_paribus_model", options: [] },
  ch2_theory_data: { kind: "mc", points: 1, answer: 0, prompt: "ch2_theory_data", options: [] },
  ch2_ppf_unattainable: { kind: "mc", points: 1, answer: 0, prompt: "ch2_ppf_unattainable", options: [] },
  ch2_ppf_tradeoff_written: { kind: "short", points: 3, answer: null, prompt: "ch2_ppf_tradeoff_written" },
  ch2_written_positive_normative: { kind: "short", points: 3, answer: null, prompt: "ch2_written_positive_normative" },
  ch2_model_map: { kind: "mc", points: 1, answer: 0, prompt: "ch2_model_map", options: [] },
  ch2_factor_market: { kind: "mc", points: 1, answer: 0, prompt: "ch2_factor_market", options: [] },
  ch3_absolute_advantage_def: { kind: "mc", points: 1, answer: 0, prompt: "ch3_absolute_advantage_def", options: [] },
  ch3_comparative_def: { kind: "mc", points: 1, answer: 0, prompt: "ch3_comparative_def", options: [] },
  ch3_terms_of_trade: { kind: "mc", points: 2, answer: 0, prompt: "ch3_terms_of_trade", options: [] },
  ch3_specialization_gain: { kind: "mc", points: 1, answer: 0, prompt: "ch3_specialization_gain", options: [] },
  ch3_who_produces_what: { kind: "mc", points: 1, answer: 0, prompt: "ch3_who_produces_what", options: [] },
  ch3_import_export: { kind: "mc", points: 1, answer: 0, prompt: "ch3_import_export", options: [] },
  ch3_self_sufficiency: { kind: "mc", points: 1, answer: 0, prompt: "ch3_self_sufficiency", options: [] },
  ch3_opp_cost_reciprocal: { kind: "mc", points: 2, answer: 0, prompt: "ch3_opp_cost_reciprocal", options: [] },
  ch3_both_gain: { kind: "mc", points: 1, answer: 0, prompt: "ch3_both_gain", options: [] },
  ch3_absolute_both: { kind: "mc", points: 2, answer: 0, prompt: "ch3_absolute_both", options: [] },
  ch3_ca_numeric_hours: { kind: "numeric", points: 2, tolerance: 0.01, answer: 2, prompt: "ch3_ca_numeric_hours" },
  ch3_ppf_trade_written: { kind: "short", points: 3, answer: null, prompt: "ch3_ppf_trade_written" },
  ch3_written_absolute_vs_comp: { kind: "short", points: 3, answer: null, prompt: "ch3_written_absolute_vs_comp" },
  ch3_trade_not_zero_sum: { kind: "mc", points: 1, answer: 0, prompt: "ch3_trade_not_zero_sum", options: [] },
  ch3_ca_table_reading: { kind: "numeric", points: 2, tolerance: 0.01, answer: 3, prompt: "ch3_ca_table_reading" },
  ch3_interdependence: { kind: "mc", points: 1, answer: 0, prompt: "ch3_interdependence", options: [] },
  ch5_elasticity_def: { kind: "mc", points: 1, answer: 0, prompt: "ch5_elasticity_def", options: [] },
  ch5_perfectly_inelastic: { kind: "mc", points: 1, answer: 0, prompt: "ch5_perfectly_inelastic", options: [] },
  ch5_perfectly_elastic: { kind: "mc", points: 1, answer: 0, prompt: "ch5_perfectly_elastic", options: [] },
  ch5_determinant_necessity: { kind: "mc", points: 1, answer: 0, prompt: "ch5_determinant_necessity", options: [] },
  ch5_time_horizon: { kind: "mc", points: 2, answer: 0, prompt: "ch5_time_horizon", options: [] },
  ch5_cross_price_substitutes: { kind: "mc", points: 2, answer: 0, prompt: "ch5_cross_price_substitutes", options: [] },
  ch5_cross_price_complements: { kind: "mc", points: 2, answer: 0, prompt: "ch5_cross_price_complements", options: [] },
  ch5_supply_elasticity: { kind: "mc", points: 1, answer: 0, prompt: "ch5_supply_elasticity", options: [] },
  ch5_total_revenue_inelastic: { kind: "mc", points: 2, answer: 0, prompt: "ch5_total_revenue_inelastic", options: [] },
  ch5_unit_elastic: { kind: "mc", points: 1, answer: 0, prompt: "ch5_unit_elastic", options: [] },
  ch5_midpoint_why: { kind: "mc", points: 1, answer: 0, prompt: "ch5_midpoint_why", options: [] },
  ch5_slope_vs_elasticity: { kind: "mc", points: 2, answer: 0, prompt: "ch5_slope_vs_elasticity", options: [] },
  ch5_income_elastic_luxury: { kind: "mc", points: 1, answer: 0, prompt: "ch5_income_elastic_luxury", options: [] },
  ch5_farm_paradox: { kind: "mc", points: 2, answer: 0, prompt: "ch5_farm_paradox", options: [] },
  ch5_elasticity_classify_num: { kind: "numeric", points: 2, tolerance: 0.01, answer: 2.5, prompt: "ch5_elasticity_classify_num" },
  ch5_written_elasticity_pricing: { kind: "short", points: 3, answer: null, prompt: "ch5_written_elasticity_pricing" },
  ch6_ceiling_binding: { kind: "mc", points: 1, answer: 0, prompt: "ch6_ceiling_binding", options: [] },
  ch6_floor_binding: { kind: "mc", points: 1, answer: 0, prompt: "ch6_floor_binding", options: [] },
  ch6_rent_control: { kind: "mc", points: 2, answer: 0, prompt: "ch6_rent_control", options: [] },
  ch6_min_wage: { kind: "mc", points: 2, answer: 0, prompt: "ch6_min_wage", options: [] },
  ch6_tax_burden_independent: { kind: "mc", points: 2, answer: 0, prompt: "ch6_tax_burden_independent", options: [] },
  ch6_tax_wedge_concept: { kind: "mc", points: 1, answer: 0, prompt: "ch6_tax_wedge_concept", options: [] },
  ch6_shortage_nonprice: { kind: "mc", points: 1, answer: 0, prompt: "ch6_shortage_nonprice", options: [] },
  ch6_surplus_consequence: { kind: "mc", points: 1, answer: 0, prompt: "ch6_surplus_consequence", options: [] },
  ch6_who_bears_inelastic: { kind: "mc", points: 2, answer: 0, prompt: "ch6_who_bears_inelastic", options: [] },
  ch6_subsidy: { kind: "mc", points: 2, answer: 0, prompt: "ch6_subsidy", options: [] },
  ch6_ceiling_calc: { kind: "numeric", points: 2, tolerance: 0.01, answer: 8, prompt: "ch6_ceiling_calc" },
  ch6_floor_calc: { kind: "numeric", points: 2, tolerance: 0.01, answer: 4, prompt: "ch6_floor_calc" },
  ch6_price_control_tradeoff: { kind: "mc", points: 1, answer: 0, prompt: "ch6_price_control_tradeoff", options: [] },
  ch6_written_rent_control: { kind: "short", points: 3, answer: null, prompt: "ch6_written_rent_control" },
  ch6_written_tax_incidence: { kind: "short", points: 3, answer: null, prompt: "ch6_written_tax_incidence" },
  ch6_shortage_or_surplus: { kind: "mc", points: 1, answer: 0, prompt: "ch6_shortage_or_surplus", options: [] },
  ch8_dwl_def: { kind: "mc", points: 1, answer: 0, prompt: "ch8_dwl_def", options: [] },
  ch8_dwl_source: { kind: "mc", points: 1, answer: 0, prompt: "ch8_dwl_source", options: [] },
  ch8_dwl_elasticity: { kind: "mc", points: 2, answer: 0, prompt: "ch8_dwl_elasticity", options: [] },
  ch8_dwl_inelastic_small: { kind: "mc", points: 2, answer: 0, prompt: "ch8_dwl_inelastic_small", options: [] },
  ch8_laffer: { kind: "mc", points: 2, answer: 0, prompt: "ch8_laffer", options: [] },
  ch8_revenue_vs_rate: { kind: "mc", points: 1, answer: 0, prompt: "ch8_revenue_vs_rate", options: [] },
  ch8_dwl_grows_square: { kind: "mc", points: 2, answer: 0, prompt: "ch8_dwl_grows_square", options: [] },
  ch8_who_pays_dwl: { kind: "mc", points: 1, answer: 0, prompt: "ch8_who_pays_dwl", options: [] },
  ch8_optimal_tax_base: { kind: "mc", points: 2, answer: 0, prompt: "ch8_optimal_tax_base", options: [] },
  ch8_dwl_calc: { kind: "numeric", points: 2, tolerance: 0.01, answer: 12, prompt: "ch8_dwl_calc" },
  ch8_revenue_calc: { kind: "numeric", points: 2, tolerance: 0.01, answer: 45, prompt: "ch8_revenue_calc" },
  ch8_total_surplus_after_tax: { kind: "mc", points: 1, answer: 0, prompt: "ch8_total_surplus_after_tax", options: [] },
  ch8_tax_incidence_dwl: { kind: "mc", points: 1, answer: 0, prompt: "ch8_tax_incidence_dwl", options: [] },
  ch8_written_dwl_size: { kind: "short", points: 3, answer: null, prompt: "ch8_written_dwl_size" },
  ch8_written_double_tax: { kind: "short", points: 3, answer: null, prompt: "ch8_written_double_tax" },
  ch8_transfer_vs_loss: { kind: "mc", points: 2, answer: 0, prompt: "ch8_transfer_vs_loss", options: [] },
  ch9_explicit_implicit: { kind: "mc", points: 1, answer: 0, prompt: "ch9_explicit_implicit", options: [] },
  ch9_economic_vs_accounting_profit: { kind: "mc", points: 2, answer: 0, prompt: "ch9_economic_vs_accounting_profit", options: [] },
  ch9_production_function: { kind: "mc", points: 1, answer: 0, prompt: "ch9_production_function", options: [] },
  ch9_diminishing_marginal_product: { kind: "mc", points: 2, answer: 0, prompt: "ch9_diminishing_marginal_product", options: [] },
  ch9_mp_mc_link: { kind: "mc", points: 2, answer: 0, prompt: "ch9_mp_mc_link", options: [] },
  ch9_fixed_cost_def: { kind: "mc", points: 1, answer: 0, prompt: "ch9_fixed_cost_def", options: [] },
  ch9_avg_fixed_falls: { kind: "mc", points: 2, answer: 0, prompt: "ch9_avg_fixed_falls", options: [] },
  ch9_mc_atc_cross: { kind: "mc", points: 1, answer: 0, prompt: "ch9_mc_atc_cross", options: [] },
  ch9_mc_below_atc: { kind: "mc", points: 2, answer: 0, prompt: "ch9_mc_below_atc", options: [] },
  ch9_efficient_scale: { kind: "mc", points: 1, answer: 0, prompt: "ch9_efficient_scale", options: [] },
  ch9_economies_diseconomies: { kind: "mc", points: 2, answer: 0, prompt: "ch9_economies_diseconomies", options: [] },
  ch9_short_run_long_run: { kind: "mc", points: 1, answer: 0, prompt: "ch9_short_run_long_run", options: [] },
  ch9_mc_calc: { kind: "numeric", points: 1, tolerance: 0.01, answer: 18, prompt: "ch9_mc_calc" },
  ch9_atc_calc: { kind: "numeric", points: 1, tolerance: 0.01, answer: 15, prompt: "ch9_atc_calc" },
  ch9_written_economic_profit: { kind: "short", points: 3, answer: null, prompt: "ch9_written_economic_profit" },
  ch9_written_mc_shape: { kind: "short", points: 3, answer: null, prompt: "ch9_written_mc_shape" },
  ch10_price_taker: { kind: "mc", points: 1, answer: 0, prompt: "ch10_price_taker", options: [] },
  ch10_mr_equals_price: { kind: "mc", points: 1, answer: 0, prompt: "ch10_mr_equals_price", options: [] },
  ch10_profit_max_rule: { kind: "mc", points: 1, answer: 0, prompt: "ch10_profit_max_rule", options: [] },
  ch10_shutdown_rule: { kind: "mc", points: 2, answer: 0, prompt: "ch10_shutdown_rule", options: [] },
  ch10_exit_rule: { kind: "mc", points: 2, answer: 0, prompt: "ch10_exit_rule", options: [] },
  ch10_sunk_fixed: { kind: "mc", points: 2, answer: 0, prompt: "ch10_sunk_fixed", options: [] },
  ch10_supply_curve: { kind: "mc", points: 2, answer: 0, prompt: "ch10_supply_curve", options: [] },
  ch10_zero_profit: { kind: "mc", points: 2, answer: 0, prompt: "ch10_zero_profit", options: [] },
  ch10_entry_effect: { kind: "mc", points: 1, answer: 0, prompt: "ch10_entry_effect", options: [] },
  ch10_pmc_calc: { kind: "numeric", points: 2, tolerance: 0.01, answer: 6, prompt: "ch10_pmc_calc" },
  ch10_profit_calc2: { kind: "numeric", points: 2, tolerance: 0.01, answer: 30, prompt: "ch10_profit_calc2" },
  ch10_loss_calc: { kind: "numeric", points: 2, tolerance: 0.01, answer: -24, prompt: "ch10_loss_calc" },
  ch10_identical_products: { kind: "mc", points: 1, answer: 0, prompt: "ch10_identical_products", options: [] },
  ch10_written_shutdown_vs_exit: { kind: "short", points: 3, answer: null, prompt: "ch10_written_shutdown_vs_exit" },
  ch10_written_zero_profit: { kind: "short", points: 3, answer: null, prompt: "ch10_written_zero_profit" },
  ch10_price_equals_minatc: { kind: "mc", points: 1, answer: 0, prompt: "ch10_price_equals_minatc", options: [] },
  ch4_demand_def: { kind: "mc", points: 1, answer: 0, prompt: "ch4_demand_def", options: [] },
  ch4_supply_def: { kind: "mc", points: 1, answer: 0, prompt: "ch4_supply_def", options: [] },
  ch4_substitute_shift: { kind: "mc", points: 1, answer: 0, prompt: "ch4_substitute_shift", options: [] },
  ch4_complement_shift: { kind: "mc", points: 1, answer: 0, prompt: "ch4_complement_shift", options: [] },
  ch4_supply_determinant: { kind: "mc", points: 1, answer: 0, prompt: "ch4_supply_determinant", options: [] },
  ch4_expectations_demand: { kind: "mc", points: 2, answer: 0, prompt: "ch4_expectations_demand", options: [] },
  ch4_equilibrium_def: { kind: "mc", points: 1, answer: 0, prompt: "ch4_equilibrium_def", options: [] },
  ch4_surplus_price: { kind: "mc", points: 1, answer: 0, prompt: "ch4_surplus_price", options: [] },
  ch4_shortage_price: { kind: "mc", points: 1, answer: 0, prompt: "ch4_shortage_price", options: [] },
  ch4_qd_calc2: { kind: "numeric", points: 1, tolerance: 0.01, answer: 7, prompt: "ch4_qd_calc2" },
  ch4_equilibrium_calc2: { kind: "numeric", points: 2, tolerance: 0.01, answer: 8, prompt: "ch4_equilibrium_calc2" },
  ch4_normal_good: { kind: "mc", points: 1, answer: 0, prompt: "ch4_normal_good", options: [] },
  ch4_written_equilibrium_adjust: { kind: "short", points: 3, answer: null, prompt: "ch4_written_equilibrium_adjust" },
  ch7_ps_def: { kind: "mc", points: 1, answer: 0, prompt: "ch7_ps_def", options: [] },
  ch7_cs_area: { kind: "mc", points: 1, answer: 0, prompt: "ch7_cs_area", options: [] },
  ch7_ps_area: { kind: "mc", points: 1, answer: 0, prompt: "ch7_ps_area", options: [] },
  ch7_willingness_to_pay: { kind: "mc", points: 1, answer: 0, prompt: "ch7_willingness_to_pay", options: [] },
  ch7_cost_seller: { kind: "mc", points: 1, answer: 0, prompt: "ch7_cost_seller", options: [] },
  ch7_efficiency_def: { kind: "mc", points: 1, answer: 0, prompt: "ch7_efficiency_def", options: [] },
  ch7_equilibrium_efficient: { kind: "mc", points: 2, answer: 0, prompt: "ch7_equilibrium_efficient", options: [] },
  ch7_underproduction_loss: { kind: "mc", points: 2, answer: 0, prompt: "ch7_underproduction_loss", options: [] },
  ch7_overproduction_loss: { kind: "mc", points: 2, answer: 0, prompt: "ch7_overproduction_loss", options: [] },
  ch7_cs_calc2: { kind: "numeric", points: 2, tolerance: 0.01, answer: 12, prompt: "ch7_cs_calc2" },
  ch7_ps_calc2: { kind: "numeric", points: 2, tolerance: 0.01, answer: 9, prompt: "ch7_ps_calc2" },
  ch7_total_surplus_def: { kind: "mc", points: 1, answer: 0, prompt: "ch7_total_surplus_def", options: [] },
  ch7_price_transfer: { kind: "mc", points: 2, answer: 0, prompt: "ch7_price_transfer", options: [] },
  ch7_written_invisible_hand: { kind: "short", points: 3, answer: null, prompt: "ch7_written_invisible_hand" },
  ch3_hard_ca_trap: { kind: "mc", points: 3, answer: 0, prompt: "ch3_hard_ca_trap", options: [] },
  ch3_hard_terms_trade: { kind: "mc", points: 3, answer: 0, prompt: "ch3_hard_terms_trade", options: [] },
  ch4_hard_shift_scenario: { kind: "mc", points: 3, answer: 0, prompt: "ch4_hard_shift_scenario", options: [] },
  ch4_hard_double_shift: { kind: "mc", points: 3, answer: 0, prompt: "ch4_hard_double_shift", options: [] },
  ch5_hard_revenue_decision: { kind: "mc", points: 3, answer: 0, prompt: "ch5_hard_revenue_decision", options: [] },
  ch5_hard_cross_elasticity: { kind: "mc", points: 3, answer: 0, prompt: "ch5_hard_cross_elasticity", options: [] },
  ch6_hard_incidence_elastic: { kind: "mc", points: 3, answer: 0, prompt: "ch6_hard_incidence_elastic", options: [] },
  ch6_hard_min_wage_who: { kind: "mc", points: 3, answer: 0, prompt: "ch6_hard_min_wage_who", options: [] },
  ch7_hard_efficiency_reason: { kind: "mc", points: 3, answer: 0, prompt: "ch7_hard_efficiency_reason", options: [] },
  ch8_hard_dwl_double: { kind: "mc", points: 3, answer: 0, prompt: "ch8_hard_dwl_double", options: [] },
  ch8_hard_tax_base_choice: { kind: "mc", points: 3, answer: 0, prompt: "ch8_hard_tax_base_choice", options: [] },
  ch9_hard_mc_atc_logic: { kind: "mc", points: 3, answer: 0, prompt: "ch9_hard_mc_atc_logic", options: [] },
  ch9_hard_economic_profit: { kind: "mc", points: 3, answer: 0, prompt: "ch9_hard_economic_profit", options: [] },
  ch10_hard_shutdown_numeric: { kind: "mc", points: 3, answer: 0, prompt: "ch10_hard_shutdown_numeric", options: [] },
  ch10_hard_longrun_entry: { kind: "mc", points: 3, answer: 0, prompt: "ch10_hard_longrun_entry", options: [] },
  ch11_source_monopoly: { kind: "mc", points: 1, answer: 0, prompt: "ch11_source_monopoly", options: [] },
  ch11_natural_monopoly: { kind: "mc", points: 3, answer: 0, prompt: "ch11_natural_monopoly", options: [] },
  ch11_price_maker: { kind: "mc", points: 1, answer: 0, prompt: "ch11_price_maker", options: [] },
  ch11_mr_less_price: { kind: "mc", points: 3, answer: 0, prompt: "ch11_mr_less_price", options: [] },
  ch11_profit_max_rule: { kind: "mc", points: 1, answer: 0, prompt: "ch11_profit_max_rule", options: [] },
  ch11_no_supply_curve: { kind: "mc", points: 3, answer: 0, prompt: "ch11_no_supply_curve", options: [] },
  ch11_dwl_source: { kind: "mc", points: 3, answer: 0, prompt: "ch11_dwl_source", options: [] },
  ch11_vs_competition: { kind: "mc", points: 2, answer: 0, prompt: "ch11_vs_competition", options: [] },
  ch11_price_discrimination: { kind: "mc", points: 3, answer: 0, prompt: "ch11_price_discrimination", options: [] },
  ch11_perfect_pd: { kind: "mc", points: 3, answer: 0, prompt: "ch11_perfect_pd", options: [] },
  ch11_regulation: { kind: "mc", points: 3, answer: 0, prompt: "ch11_regulation", options: [] },
  ch11_patent_tradeoff: { kind: "mc", points: 3, answer: 0, prompt: "ch11_patent_tradeoff", options: [] },
  ch11_markup_elasticity: { kind: "mc", points: 3, answer: 0, prompt: "ch11_markup_elasticity", options: [] },
  ch11_numeric_mr: { kind: "numeric", points: 2, tolerance: 0.01, answer: 20, prompt: "ch11_numeric_mr" },
  ch11_numeric_price: { kind: "numeric", points: 2, tolerance: 0.01, answer: 60, prompt: "ch11_numeric_price" },
  ch11_written_dwl: { kind: "short", points: 3, answer: null, prompt: "ch11_written_dwl" },
  ch11_written_price_disc: { kind: "short", points: 3, answer: null, prompt: "ch11_written_price_disc" },
  ch11_antitrust: { kind: "mc", points: 2, answer: 0, prompt: "ch11_antitrust", options: [] },
  ch11_two_effects_calc: { kind: "mc", points: 3, answer: 0, prompt: "ch11_two_effects_calc", options: [] },
  ch11_welfare_transfer: { kind: "mc", points: 3, answer: 0, prompt: "ch11_welfare_transfer", options: [] },
  ch12_features: { kind: "mc", points: 1, answer: 0, prompt: "ch12_features", options: [] },
  ch12_differentiation: { kind: "mc", points: 1, answer: 0, prompt: "ch12_differentiation", options: [] },
  ch12_sr_profit: { kind: "mc", points: 1, answer: 0, prompt: "ch12_sr_profit", options: [] },
  ch12_lr_entry: { kind: "mc", points: 3, answer: 0, prompt: "ch12_lr_entry", options: [] },
  ch12_excess_capacity: { kind: "mc", points: 3, answer: 0, prompt: "ch12_excess_capacity", options: [] },
  ch12_markup_price: { kind: "mc", points: 3, answer: 0, prompt: "ch12_markup_price", options: [] },
  ch12_vs_perfect_comp: { kind: "mc", points: 3, answer: 0, prompt: "ch12_vs_perfect_comp", options: [] },
  ch12_advertising_debate: { kind: "mc", points: 3, answer: 0, prompt: "ch12_advertising_debate", options: [] },
  ch12_brand_names: { kind: "mc", points: 3, answer: 0, prompt: "ch12_brand_names", options: [] },
  ch12_variety_benefit: { kind: "mc", points: 3, answer: 0, prompt: "ch12_variety_benefit", options: [] },
  ch12_business_stealing: { kind: "mc", points: 3, answer: 0, prompt: "ch12_business_stealing", options: [] },
  ch12_examples: { kind: "mc", points: 1, answer: 0, prompt: "ch12_examples", options: [] },
  ch12_demand_elastic: { kind: "mc", points: 3, answer: 0, prompt: "ch12_demand_elastic", options: [] },
  ch12_written_lr: { kind: "short", points: 3, answer: null, prompt: "ch12_written_lr" },
  ch12_written_advertising: { kind: "short", points: 3, answer: null, prompt: "ch12_written_advertising" },
  ch12_efficient_scale_gap: { kind: "mc", points: 3, answer: 0, prompt: "ch12_efficient_scale_gap", options: [] },
  ch13_definition: { kind: "mc", points: 1, answer: 0, prompt: "ch13_definition", options: [] },
  ch13_interdependence: { kind: "mc", points: 1, answer: 0, prompt: "ch13_interdependence", options: [] },
  ch13_collusion: { kind: "mc", points: 1, answer: 0, prompt: "ch13_collusion", options: [] },
  ch13_cartel_unstable: { kind: "mc", points: 3, answer: 0, prompt: "ch13_cartel_unstable", options: [] },
  ch13_prisoners_dilemma: { kind: "mc", points: 3, answer: 0, prompt: "ch13_prisoners_dilemma", options: [] },
  ch13_output_effect: { kind: "mc", points: 3, answer: 0, prompt: "ch13_output_effect", options: [] },
  ch13_size_effect: { kind: "mc", points: 3, answer: 0, prompt: "ch13_size_effect", options: [] },
  ch13_repeated_game: { kind: "mc", points: 3, answer: 0, prompt: "ch13_repeated_game", options: [] },
  ch13_antitrust_oligopoly: { kind: "mc", points: 2, answer: 0, prompt: "ch13_antitrust_oligopoly", options: [] },
  ch13_tit_for_tat: { kind: "mc", points: 3, answer: 0, prompt: "ch13_tit_for_tat", options: [] },
  ch13_public_goods_link: { kind: "mc", points: 3, answer: 0, prompt: "ch13_public_goods_link", options: [] },
  ch13_written_cartel: { kind: "short", points: 3, answer: null, prompt: "ch13_written_cartel" },
  ch13_written_pd: { kind: "short", points: 3, answer: null, prompt: "ch13_written_pd" },
  ch13_concentration: { kind: "mc", points: 2, answer: 0, prompt: "ch13_concentration", options: [] },
  ch14_derived_demand: { kind: "mc", points: 3, answer: 0, prompt: "ch14_derived_demand", options: [] },
  ch14_vmpl: { kind: "mc", points: 3, answer: 0, prompt: "ch14_vmpl", options: [] },
  ch14_vmpl_calc: { kind: "numeric", points: 2, tolerance: 0.01, answer: 40, prompt: "ch14_vmpl_calc" },
  ch14_labor_demand_shift: { kind: "mc", points: 3, answer: 0, prompt: "ch14_labor_demand_shift", options: [] },
  ch14_labor_supply: { kind: "mc", points: 1, answer: 0, prompt: "ch14_labor_supply", options: [] },
  ch14_marginal_product_labor: { kind: "mc", points: 3, answer: 0, prompt: "ch14_marginal_product_labor", options: [] },
  ch14_complementary_inputs: { kind: "mc", points: 3, answer: 0, prompt: "ch14_complementary_inputs", options: [] },
  ch14_wage_determination: { kind: "mc", points: 1, answer: 0, prompt: "ch14_wage_determination", options: [] },
  ch14_other_factors: { kind: "mc", points: 1, answer: 0, prompt: "ch14_other_factors", options: [] },
  ch14_factor_linkage: { kind: "mc", points: 3, answer: 0, prompt: "ch14_factor_linkage", options: [] },
  ch14_monopsony: { kind: "mc", points: 3, answer: 0, prompt: "ch14_monopsony", options: [] },
  ch14_human_capital: { kind: "mc", points: 1, answer: 0, prompt: "ch14_human_capital", options: [] },
  ch14_written_labor_demand: { kind: "short", points: 3, answer: null, prompt: "ch14_written_labor_demand" },
  ch14_written_wage_gap: { kind: "short", points: 3, answer: null, prompt: "ch14_written_wage_gap" },
  ch14_supply_shift_wage: { kind: "mc", points: 3, answer: 0, prompt: "ch14_supply_shift_wage", options: [] },
  ch15_definition: { kind: "mc", points: 1, answer: 0, prompt: "ch15_definition", options: [] },
  ch15_negative_over: { kind: "mc", points: 3, answer: 0, prompt: "ch15_negative_over", options: [] },
  ch15_positive_under: { kind: "mc", points: 3, answer: 0, prompt: "ch15_positive_under", options: [] },
  ch15_pigovian: { kind: "mc", points: 1, answer: 0, prompt: "ch15_pigovian", options: [] },
  ch15_subsidy_positive: { kind: "mc", points: 3, answer: 0, prompt: "ch15_subsidy_positive", options: [] },
  ch15_coase: { kind: "mc", points: 3, answer: 0, prompt: "ch15_coase", options: [] },
  ch15_coase_fails: { kind: "mc", points: 3, answer: 0, prompt: "ch15_coase_fails", options: [] },
  ch15_tradable_permits: { kind: "mc", points: 3, answer: 0, prompt: "ch15_tradable_permits", options: [] },
  ch15_tax_vs_permits: { kind: "mc", points: 3, answer: 0, prompt: "ch15_tax_vs_permits", options: [] },
  ch15_command_control: { kind: "mc", points: 3, answer: 0, prompt: "ch15_command_control", options: [] },
  ch15_internalize: { kind: "mc", points: 1, answer: 0, prompt: "ch15_internalize", options: [] },
  ch15_private_solutions: { kind: "mc", points: 1, answer: 0, prompt: "ch15_private_solutions", options: [] },
  ch15_written_pollution: { kind: "short", points: 3, answer: null, prompt: "ch15_written_pollution" },
  ch15_written_coase: { kind: "short", points: 3, answer: null, prompt: "ch15_written_coase" },
  ch15_optimal_not_zero: { kind: "mc", points: 3, answer: 0, prompt: "ch15_optimal_not_zero", options: [] },
  ch16_asym_info: { kind: "mc", points: 1, answer: 0, prompt: "ch16_asym_info", options: [] },
  ch16_adverse_selection: { kind: "mc", points: 3, answer: 0, prompt: "ch16_adverse_selection", options: [] },
  ch16_lemons: { kind: "mc", points: 3, answer: 0, prompt: "ch16_lemons", options: [] },
  ch16_moral_hazard: { kind: "mc", points: 3, answer: 0, prompt: "ch16_moral_hazard", options: [] },
  ch16_signaling: { kind: "mc", points: 3, answer: 0, prompt: "ch16_signaling", options: [] },
  ch16_screening: { kind: "mc", points: 3, answer: 0, prompt: "ch16_screening", options: [] },
  ch16_education_signal: { kind: "mc", points: 3, answer: 0, prompt: "ch16_education_signal", options: [] },
  ch16_warranty_signal: { kind: "mc", points: 3, answer: 0, prompt: "ch16_warranty_signal", options: [] },
  ch16_insurance_adverse: { kind: "mc", points: 3, answer: 0, prompt: "ch16_insurance_adverse", options: [] },
  ch16_deductible: { kind: "mc", points: 3, answer: 0, prompt: "ch16_deductible", options: [] },
  ch16_efficiency_wages: { kind: "mc", points: 3, answer: 0, prompt: "ch16_efficiency_wages", options: [] },
  ch16_written_asym: { kind: "short", points: 3, answer: null, prompt: "ch16_written_asym" },
  ch16_written_signaling: { kind: "short", points: 3, answer: null, prompt: "ch16_written_signaling" },
  ch17_definition: { kind: "mc", points: 1, answer: 0, prompt: "ch17_definition", options: [] },
  ch17_bounded_rationality: { kind: "mc", points: 3, answer: 0, prompt: "ch17_bounded_rationality", options: [] },
  ch17_overconfidence: { kind: "mc", points: 1, answer: 0, prompt: "ch17_overconfidence", options: [] },
  ch17_loss_aversion: { kind: "mc", points: 3, answer: 0, prompt: "ch17_loss_aversion", options: [] },
  ch17_endowment: { kind: "mc", points: 3, answer: 0, prompt: "ch17_endowment", options: [] },
  ch17_anchoring: { kind: "mc", points: 3, answer: 0, prompt: "ch17_anchoring", options: [] },
  ch17_framing: { kind: "mc", points: 3, answer: 0, prompt: "ch17_framing", options: [] },
  ch17_time_inconsistency: { kind: "mc", points: 3, answer: 0, prompt: "ch17_time_inconsistency", options: [] },
  ch17_sunk_cost_fallacy: { kind: "mc", points: 3, answer: 0, prompt: "ch17_sunk_cost_fallacy", options: [] },
  ch17_ultimatum: { kind: "mc", points: 3, answer: 0, prompt: "ch17_ultimatum", options: [] },
  ch17_nudge: { kind: "mc", points: 3, answer: 0, prompt: "ch17_nudge", options: [] },
  ch17_mental_accounting: { kind: "mc", points: 3, answer: 0, prompt: "ch17_mental_accounting", options: [] },
  ch17_written_biases: { kind: "short", points: 3, answer: null, prompt: "ch17_written_biases" },
  ch17_written_nudge: { kind: "short", points: 3, answer: null, prompt: "ch17_written_nudge" },
  ch12_nonprice_comp: { kind: "mc", points: 1, answer: 0, prompt: "ch12_nonprice_comp", options: [] },
  ch12_number_products: { kind: "mc", points: 3, answer: 0, prompt: "ch12_number_products", options: [] },
  ch12_vs_monopoly: { kind: "mc", points: 3, answer: 0, prompt: "ch12_vs_monopoly", options: [] },
  ch12_markup_reason: { kind: "mc", points: 3, answer: 0, prompt: "ch12_markup_reason", options: [] },
  ch12_written_efficiency: { kind: "short", points: 3, answer: null, prompt: "ch12_written_efficiency" },
  ch13_dominant_check: { kind: "mc", points: 3, answer: 0, prompt: "ch13_dominant_check", options: [] },
  ch13_oligopoly_price: { kind: "mc", points: 2, answer: 0, prompt: "ch13_oligopoly_price", options: [] },
  ch13_kinked: { kind: "mc", points: 3, answer: 0, prompt: "ch13_kinked", options: [] },
  ch13_collusion_detect: { kind: "mc", points: 3, answer: 0, prompt: "ch13_collusion_detect", options: [] },
  ch13_game_advertise: { kind: "mc", points: 3, answer: 0, prompt: "ch13_game_advertise", options: [] },
  ch13_written_oligopoly_output: { kind: "short", points: 3, answer: null, prompt: "ch13_written_oligopoly_output" },
  ch14_compensating_diff: { kind: "mc", points: 3, answer: 0, prompt: "ch14_compensating_diff", options: [] },
  ch14_union: { kind: "mc", points: 3, answer: 0, prompt: "ch14_union", options: [] },
  ch14_capital_return: { kind: "mc", points: 1, answer: 0, prompt: "ch14_capital_return", options: [] },
  ch14_superstar: { kind: "mc", points: 3, answer: 0, prompt: "ch14_superstar", options: [] },
  ch14_discrimination: { kind: "mc", points: 3, answer: 0, prompt: "ch14_discrimination", options: [] },
  ch14_written_superstar: { kind: "short", points: 3, answer: null, prompt: "ch14_written_superstar" },
  ch15_technology_spillover: { kind: "mc", points: 3, answer: 0, prompt: "ch15_technology_spillover", options: [] },
  ch15_double_counting: { kind: "mc", points: 3, answer: 0, prompt: "ch15_double_counting", options: [] },
  ch15_gas_tax: { kind: "mc", points: 3, answer: 0, prompt: "ch15_gas_tax", options: [] },
  ch15_permits_vs_tax_uncertainty: { kind: "mc", points: 3, answer: 0, prompt: "ch15_permits_vs_tax_uncertainty", options: [] },
  ch15_written_optimal_pollution: { kind: "short", points: 3, answer: null, prompt: "ch15_written_optimal_pollution" },
  ch16_hidden_char_action: { kind: "mc", points: 3, answer: 0, prompt: "ch16_hidden_char_action", options: [] },
  ch16_used_car_remedy: { kind: "mc", points: 3, answer: 0, prompt: "ch16_used_car_remedy", options: [] },
  ch16_insurance_mandate: { kind: "mc", points: 3, answer: 0, prompt: "ch16_insurance_mandate", options: [] },
  ch16_principal_agent: { kind: "mc", points: 3, answer: 0, prompt: "ch16_principal_agent", options: [] },
  ch16_stock_options: { kind: "mc", points: 3, answer: 0, prompt: "ch16_stock_options", options: [] },
  ch16_screening_insurance: { kind: "mc", points: 3, answer: 0, prompt: "ch16_screening_insurance", options: [] },
  ch16_reputation: { kind: "mc", points: 1, answer: 0, prompt: "ch16_reputation", options: [] },
  ch16_political_info: { kind: "mc", points: 3, answer: 0, prompt: "ch16_political_info", options: [] },
  ch16_condorcet: { kind: "mc", points: 3, answer: 0, prompt: "ch16_condorcet", options: [] },
  ch16_arrow: { kind: "mc", points: 3, answer: 0, prompt: "ch16_arrow", options: [] },
  ch16_written_lemons: { kind: "short", points: 3, answer: null, prompt: "ch16_written_lemons" },
  ch16_written_moral_hazard: { kind: "short", points: 3, answer: null, prompt: "ch16_written_moral_hazard" },
  ch17_availability: { kind: "mc", points: 3, answer: 0, prompt: "ch17_availability", options: [] },
  ch17_confirmation: { kind: "mc", points: 3, answer: 0, prompt: "ch17_confirmation", options: [] },
  ch17_status_quo: { kind: "mc", points: 1, answer: 0, prompt: "ch17_status_quo", options: [] },
  ch17_rational_model: { kind: "mc", points: 1, answer: 0, prompt: "ch17_rational_model", options: [] },
  ch17_gambler: { kind: "mc", points: 3, answer: 0, prompt: "ch17_gambler", options: [] },
  ch17_present_bias_saving: { kind: "mc", points: 3, answer: 0, prompt: "ch17_present_bias_saving", options: [] },
  ch17_commitment: { kind: "mc", points: 3, answer: 0, prompt: "ch17_commitment", options: [] },
  ch17_fairness_pricing: { kind: "mc", points: 3, answer: 0, prompt: "ch17_fairness_pricing", options: [] },
  ch17_choice_overload: { kind: "mc", points: 3, answer: 0, prompt: "ch17_choice_overload", options: [] },
  ch17_written_behavioral_policy: { kind: "short", points: 3, answer: null, prompt: "ch17_written_behavioral_policy" },
  ch17_written_loss_aversion: { kind: "short", points: 3, answer: null, prompt: "ch17_written_loss_aversion" },
  // Chapter 8 (textbook curriculum) — Consumer Choice static items (correct option authored first)
  cc8_budget_def: { kind: "mc", points: 1, answer: 0, prompt: "cc8_budget_def", options: [] },
  cc8_budget_slope_meaning: { kind: "mc", points: 1, answer: 0, prompt: "cc8_budget_slope_meaning", options: [] },
  cc8_income_parallel: { kind: "mc", points: 1, answer: 0, prompt: "cc8_income_parallel", options: [] },
  cc8_price_pivot: { kind: "mc", points: 1, answer: 0, prompt: "cc8_price_pivot", options: [] },
  cc8_dmu_def: { kind: "mc", points: 1, answer: 0, prompt: "cc8_dmu_def", options: [] },
  cc8_tu_vs_mu: { kind: "mc", points: 1, answer: 0, prompt: "cc8_tu_vs_mu", options: [] },
  cc8_equimarginal_rule: { kind: "mc", points: 1, answer: 0, prompt: "cc8_equimarginal_rule", options: [] },
  cc8_why_per_dollar: { kind: "mc", points: 1, answer: 0, prompt: "cc8_why_per_dollar", options: [] },
  cc8_ic_def: { kind: "mc", points: 1, answer: 0, prompt: "cc8_ic_def", options: [] },
  cc8_ic_higher: { kind: "mc", points: 1, answer: 0, prompt: "cc8_ic_higher", options: [] },
  cc8_ic_no_cross: { kind: "mc", points: 2, answer: 0, prompt: "cc8_ic_no_cross", options: [] },
  cc8_ic_bowed: { kind: "mc", points: 1, answer: 0, prompt: "cc8_ic_bowed", options: [] },
  cc8_mrs_def: { kind: "mc", points: 1, answer: 0, prompt: "cc8_mrs_def", options: [] },
  cc8_tangency_rule: { kind: "mc", points: 1, answer: 0, prompt: "cc8_tangency_rule", options: [] },
  cc8_two_routes: { kind: "mc", points: 2, answer: 0, prompt: "cc8_two_routes", options: [] },
  cc8_substitution_effect: { kind: "mc", points: 1, answer: 0, prompt: "cc8_substitution_effect", options: [] },
  cc8_income_effect: { kind: "mc", points: 1, answer: 0, prompt: "cc8_income_effect", options: [] },
  cc8_law_of_demand: { kind: "mc", points: 1, answer: 0, prompt: "cc8_law_of_demand", options: [] },
  cc8_price_consumption_path: { kind: "mc", points: 2, answer: 0, prompt: "cc8_price_consumption_path", options: [] },
  cc8_diamond_water: { kind: "mc", points: 1, answer: 0, prompt: "cc8_diamond_water", options: [] },
  cc8_diamond_surplus: { kind: "mc", points: 2, answer: 0, prompt: "cc8_diamond_surplus", options: [] },
  cc8_utility_as_if: { kind: "mc", points: 1, answer: 0, prompt: "cc8_utility_as_if", options: [] },
  cc8_equimarginal_general: { kind: "mc", points: 1, answer: 0, prompt: "cc8_equimarginal_general", options: [] },
  // Chapter 2, textbook-aligned (Dec 2026)
  ch2t_correlation_def: { kind: "mc", points: 1, answer: 0, prompt: "ch2t_correlation_def", options: [] },
  ch2t_confounder: { kind: "mc", points: 1, answer: 0, prompt: "ch2t_confounder", options: [] },
  ch2t_reverse_causation: { kind: "mc", points: 1, answer: 0, prompt: "ch2t_reverse_causation", options: [] },
  ch2t_selection: { kind: "mc", points: 1, answer: 0, prompt: "ch2t_selection", options: [] },
  ch2t_counterfactual_def: { kind: "mc", points: 1, answer: 0, prompt: "ch2t_counterfactual_def", options: [] },
  ch2t_control_group_calc: { kind: "mc", points: 2, answer: 0, prompt: "ch2t_control_group_calc", options: [] },
  ch2t_compared_to_what: { kind: "mc", points: 1, answer: 0, prompt: "ch2t_compared_to_what", options: [] },
  ch2t_disagree_values: { kind: "mc", points: 1, answer: 0, prompt: "ch2t_disagree_values", options: [] },
  ch2t_written_causation: { kind: "short", points: 3, answer: null, prompt: "A city notices that neighborhoods with more parks have lower crime. (a) Give one reason this correlation might not mean that parks reduce crime, naming the type of problem. (b) Describe a better comparison you could use to estimate the effect of building a new park.", rubric: "Full credit: (a) a valid alternative explanation correctly named: a lurking third variable (e.g., wealthier neighborhoods have both more parks and less crime), reverse causation (safer areas attract park investment), or selection; (b) a credible comparison: e.g., compare the change in crime where a new park opens with the change over the same period in similar neighborhoods without a new park (before-and-after with a control group). Partial credit: about 1.5 points per part; a correct idea without naming the problem in (a) earns partial credit." },
  // Textbook-aligned replacements, Ch 1, 7, 11, 13, 14, 16, 17 (Dec 2026)
  ch1t_economic_questions: { kind: "mc", points: 1, answer: 0, prompt: "ch1t_economic_questions", options: [] },
  ch1t_recession_inside_ppf: { kind: "mc", points: 1, answer: 0, prompt: "ch1t_recession_inside_ppf", options: [] },
  ch1t_daycare_fine: { kind: "mc", points: 1, answer: 0, prompt: "ch1t_daycare_fine", options: [] },
  ch1t_rules_of_game: { kind: "mc", points: 1, answer: 0, prompt: "ch1t_rules_of_game", options: [] },
  ch1t_written_unintended: { kind: "short", points: 3, answer: null, prompt: "Describe a policy (real or invented) that creates an incentive with an unintended consequence, like the pastry subsidy in Verenia or the daycare late fee. Explain (a) the incentive the policy creates and (b) why people's response differs from what the planners intended.", rubric: "Full credit: (1) a clear policy example; (2) correctly identifies the incentive it creates (what becomes cheaper, more rewarding or more costly); (3) explains the unintended response: people respond to the actual incentive, not the intended one, with a plausible mechanism. About 1 point per element." },
  ch7t_dwl_tax_calc: { kind: "mc", points: 2, answer: 0, prompt: "ch7t_dwl_tax_calc", options: [] },
  ch7t_revenue_is_transfer: { kind: "mc", points: 1, answer: 0, prompt: "ch7t_revenue_is_transfer", options: [] },
  ch7t_gains_trade_calc: { kind: "mc", points: 2, answer: 0, prompt: "ch7t_gains_trade_calc", options: [] },
  ch7t_tariff_net_loss: { kind: "mc", points: 2, answer: 0, prompt: "ch7t_tariff_net_loss", options: [] },
  ch7t_quota_vs_tariff: { kind: "mc", points: 1, answer: 0, prompt: "ch7t_quota_vs_tariff", options: [] },
  ch7t_written_tax_cost: { kind: "short", points: 3, answer: null, prompt: "A politician says, \u201cThis tax costs society exactly the amount of revenue it raises.\u201d Explain why this is wrong, and use the idea of deadweight loss to explain why a large tax on a good with elastic demand can be especially costly.", rubric: "Full credit: (1) revenue is a transfer from buyers and sellers to the government, not a loss to society; (2) the true cost is the deadweight loss: surplus from trades that no longer happen; (3) with elastic demand quantity falls a lot, so many trades vanish and the deadweight loss is large relative to revenue (a large tax makes this worse). About 1 point per element." },
  ch11t_network_effects: { kind: "mc", points: 1, answer: 0, prompt: "ch11t_network_effects", options: [] },
  ch11t_mr_rule: { kind: "mc", points: 2, answer: 0, prompt: "ch11t_mr_rule", options: [] },
  ch13t_credible_threat: { kind: "mc", points: 1, answer: 0, prompt: "ch13t_credible_threat", options: [] },
  ch13t_hhi_calc: { kind: "mc", points: 2, answer: 0, prompt: "ch13t_hhi_calc", options: [] },
  ch13t_contestable: { kind: "mc", points: 1, answer: 0, prompt: "ch13t_contestable", options: [] },
  ch13t_written_concentration: { kind: "short", points: 3, answer: null, prompt: "Explain how the four-firm concentration ratio (CR4) and the Herfindahl\u2013Hirschman Index (HHI) are calculated and how they differ. Then give one reason a high concentration figure might overstate how much market power firms really have.", rubric: "Full credit: (1) CR4 = combined market share of the four largest firms; (2) HHI = sum of the squared percentage shares of the firms, which gives large firms extra weight (so it can tell apart markets the CR4 treats alike); (3) a valid reason concentration can mislead: the market is defined too narrowly (imports or substitutes ignored) or the market is contestable (free entry keeps prices near average total cost). About 1 point per element." },
  ch14t_economic_rent_calc: { kind: "mc", points: 2, answer: 0, prompt: "ch14t_economic_rent_calc", options: [] },
  ch14t_written_rent: { kind: "short", points: 3, answer: null, prompt: "Using a top athlete or performer as an example, explain what economic rent is and why so much of a star's pay can be economic rent. Then explain why a tax on economic rent does not reduce how much of the factor is supplied.", rubric: "Full credit: (1) economic rent = payment above the factor's opportunity cost (what is needed to keep it in its current use); (2) a star's talent is scarce, in nearly fixed supply, so pay is driven by demand and most of it is rent; (3) taxing rent leaves the payment still above the opportunity cost, so the star would still supply the same effort or work. About 1 point per element." },
  ch16t_screening_calc: { kind: "mc", points: 2, answer: 0, prompt: "ch16t_screening_calc", options: [] },
  ch16t_costly_repairs: { kind: "mc", points: 1, answer: 0, prompt: "ch16t_costly_repairs", options: [] },
  ch16t_online_reputation: { kind: "mc", points: 1, answer: 0, prompt: "ch16t_online_reputation", options: [] },
  ch17t_beta_calc: { kind: "mc", points: 2, answer: 0, prompt: "ch17t_beta_calc", options: [] },
  ch17t_loss_averse_bet: { kind: "mc", points: 2, answer: 0, prompt: "ch17t_loss_averse_bet", options: [] },
  ch17t_lost_ticket: { kind: "mc", points: 1, answer: 0, prompt: "ch17t_lost_ticket", options: [] },
  ch17t_default_rate: { kind: "mc", points: 1, answer: 0, prompt: "ch17t_default_rate", options: [] },
  ch17t_experience: { kind: "mc", points: 1, answer: 0, prompt: "ch17t_experience", options: [] },
  ch17t_gym_contract: { kind: "mc", points: 1, answer: 0, prompt: "ch17t_gym_contract", options: [] },
};

function buildItem(genId: string, seed: number): Built | null {
  if (GEN[genId]) return GEN[genId](mulberry32((seed >>> 0) || 1));
  if (STATIC[genId]) return STATIC[genId];
  return null;
}

// ---------------------------------------------------------------------------
//  AI grading for written answers — provider-agnostic.
//
//  Provider is chosen by which API key is present (instructors set whichever
//  they have). Precedence: an explicit AI_PROVIDER override, else Anthropic if
//  ANTHROPIC_API_KEY is set, else Gemini if GEMINI_API_KEY is set, else none
//  (written answers fall back to pending instructor review).
//    Secrets:
//      ANTHROPIC_API_KEY   -> uses Claude (api.anthropic.com)
//      GEMINI_API_KEY      -> uses Google Gemini free tier
//      AI_PROVIDER         -> optional 'anthropic' | 'gemini' to force one
// ---------------------------------------------------------------------------
function buildGradingPrompt(prompt: string, rubric: string, answer: string, maxPoints: number) {
  const sys = "You are grading a short economics answer. Grade ONLY against the rubric. " +
    "Return strict JSON: {\"score\": <0.." + maxPoints + ">, \"feedback\": \"<one or two sentences>\"}. " +
    "No prose outside the JSON.";
  const user = "Question: " + prompt + "\nRubric: " + rubric + "\nStudent answer: " + answer +
    "\nAward partial credit per rubric element. Max " + maxPoints + " points.";
  return { sys, user };
}

function parseGrade(text: string, maxPoints: number): { score: number; feedback: string } | null {
  try {
    const clean = text.replace(/```json|```/g, "").trim();
    const parsed = JSON.parse(clean);
    let sc = Number(parsed.score);
    if (isNaN(sc)) return null;
    sc = Math.max(0, Math.min(maxPoints, sc));
    return { score: sc, feedback: String(parsed.feedback || "") };
  } catch {
    return null;
  }
}

async function gradeWithAnthropic(key: string, sys: string, user: string, maxPoints: number) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-4-6", max_tokens: 300, system: sys,
      messages: [{ role: "user", content: user }],
    }),
  });
  const data = await res.json();
  const text = (data.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
  return parseGrade(text, maxPoints);
}

async function gradeWithGemini(key: string, sys: string, user: string, maxPoints: number) {
  // Gemini free tier. System instruction + user prompt combined; ask for JSON.
  const model = Deno.env.get("GEMINI_MODEL") ?? "gemini-1.5-flash";
  const endpoint = "https://generativelanguage.googleapis.com/v1beta/models/" +
    model + ":generateContent?key=" + key;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: sys }] },
      contents: [{ parts: [{ text: user }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 300, responseMimeType: "application/json" },
    }),
  });
  const data = await res.json();
  let text = "";
  try {
    text = (data.candidates?.[0]?.content?.parts || []).map((p: any) => p.text || "").join("");
  } catch { text = ""; }
  return parseGrade(text, maxPoints);
}

async function gradeWritten(prompt: string, rubric: string, answer: string, maxPoints: number):
  Promise<{ score: number; feedback: string } | null> {
  if (!answer) return null;
  const anthropicKey = Deno.env.get("ANTHROPIC_API_KEY");
  const geminiKey = Deno.env.get("GEMINI_API_KEY");
  const override = (Deno.env.get("AI_PROVIDER") || "").toLowerCase();

  // decide provider
  let provider: "anthropic" | "gemini" | null = null;
  if (override === "anthropic" && anthropicKey) provider = "anthropic";
  else if (override === "gemini" && geminiKey) provider = "gemini";
  else if (!override && anthropicKey) provider = "anthropic";
  else if (!override && geminiKey) provider = "gemini";
  if (!provider) return null;   // no key configured -> pending review

  const { sys, user } = buildGradingPrompt(prompt, rubric, answer, maxPoints);
  try {
    if (provider === "anthropic") return await gradeWithAnthropic(anthropicKey!, sys, user, maxPoints);
    return await gradeWithGemini(geminiKey!, sys, user, maxPoints);
  } catch {
    return null;   // any failure -> pending instructor review
  }
}

// ---------------------------------------------------------------------------
interface Item { generator_id: string; seed: number; submitted: string; }
interface Payload { exam_id?: string; chapter?: number; course_id?: string; items: Item[]; submission_id?: string; }

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  const authHeader = req.headers.get("Authorization") ?? "";
  const userClient = createClient(url, anon, { global: { headers: { Authorization: authHeader } } });
  const { data: userData, error: userErr } = await userClient.auth.getUser();
  if (userErr || !userData?.user) return json({ error: "not authenticated" }, 401);
  const userId = userData.user.id;

  let p: Payload;
  try { p = await req.json(); } catch { return json({ error: "bad json" }, 400); }
  if (!p || !Array.isArray(p.items)) return json({ error: "items[] required" }, 400);

  const admin = createClient(url, service);

  // access gate: an active enrollment is required to submit a graded quiz.
  // A student can be enrolled in more than one course (B1 and B2, or a self-study
  // course alongside a professor course), so do NOT use .maybeSingle() here --
  // it errors on multiple rows and would 403 the student. Require >=1 active row.
  const { data: enrolls } = await admin
    .from("im_enrollment").select("status")
    .eq("user_id", userId).eq("status", "active");
  if (!enrolls || enrolls.length === 0) {
    return json({ error: "no active enrollment", code: "ENROLL_REQUIRED" }, 403);
  }

  // --- IDEMPOTENCY (im_76) --------------------------------------------------
  // The client retries a failed submit with the SAME submission_id. Without a
  // claim, a retry that lands after the original quietly succeeded would insert
  // every answer twice and bump quiz_attempts twice. Degrades to the old
  // behaviour if im_76 has not been run yet, so deploy order does not matter.
  const submissionId = typeof p.submission_id === "string" && p.submission_id ? p.submission_id : null;
  let receiptClaimed = false;
  if (submissionId) {
    const { data: claim, error: claimErr } = await admin.rpc("im_claim_submission", {
      p_submission_id: submissionId,
      p_student: userId,
      p_course: p.course_id ?? null,
      p_kind: p.exam_id ? "exam" : "quiz",
      p_ref: p.exam_id ? String(p.exam_id) : (p.chapter !== undefined && p.chapter !== null ? String(p.chapter) : null),
    });
    if (claimErr) {
      // Unknown function => im_76 not applied. Carry on without dedupe rather
      // than refusing a submission the student cannot otherwise make.
      if (String(claimErr.message || "").indexOf("function") === -1) {
        return json({ error: "could not register submission: " + claimErr.message }, 500);
      }
    } else {
      const row = Array.isArray(claim) ? claim[0] : claim;
      if (row && row.claimed === false) {
        if (row.prior) return json(row.prior);          // already graded: replay it
        // Another worker is mid-grade on this very submission. Not an error.
        return json({ ok: false, in_flight: true, retry_after_ms: 1500 });
      }
      receiptClaimed = true;
    }
  }

  let score = 0, total = 0, pending = 0;
  const rows: any[] = [];
  const nowIso = new Date().toISOString();

  for (const it of p.items) {
    const built = buildItem(it.generator_id, it.seed);
    if (!built) continue;
    total += built.points;

    if (built.kind === "short") {
      // AI-graded written answer
      const ai = await gradeWritten(built.prompt, built.rubric || "", it.submitted || "", built.points);
      if (ai) {
        score += ai.score;
        rows.push({
          exam_id: p.exam_id ?? null, student_id: userId, course_id: p.course_id ?? null,
          generator_id: it.generator_id, seed: it.seed, submitted_value: it.submitted ?? null,
          is_correct: null, points_earned: ai.score, ai_score: ai.score, ai_feedback: ai.feedback,
          ai_graded_at: nowIso, graded_at: nowIso, created_at: nowIso,
        });
      } else {
        pending++;
        rows.push({
          exam_id: p.exam_id ?? null, student_id: userId, course_id: p.course_id ?? null,
          generator_id: it.generator_id, seed: it.seed, submitted_value: it.submitted ?? null,
          is_correct: null, points_earned: null, created_at: nowIso,   // pending instructor review
        });
      }
      continue;
    }

    // auto-graded MC / numeric
    let ok = false;
    if (built.kind === "mc") {
      ok = parseInt(it.submitted, 10) === built.answer;
        } else {
      // Numeric: normalize the student's entry so formatting never penalizes a
      // correct value -- strip thousands commas, spaces, and $ / % before parse.
      // "32,000", "$32,000", "32 000", "32000.0" all match 32000.
      const cleaned = String(it.submitted == null ? "" : it.submitted).replace(/[,\s$%]/g, "");
      const v = parseFloat(cleaned);
      const tol = typeof built.tolerance === "number" ? built.tolerance : 0.01;
      ok = !isNaN(v) && built.answer !== null && Math.abs(v - built.answer) <= tol;
    }
    if (ok) score += built.points;
    rows.push({
      exam_id: p.exam_id ?? null, student_id: userId, course_id: p.course_id ?? null,
      generator_id: it.generator_id, seed: it.seed, submitted_value: it.submitted ?? null,
      is_correct: ok, points_earned: ok ? built.points : 0, graded_at: nowIso, created_at: nowIso,
    });
  }

  // A submission that graded NOTHING must never report success. buildItem()
  // returns null for a generator id this function does not know and the loop
  // above just `continue`s, so an unknown id silently produces zero rows -- and
  // the student saw a green "Quiz submitted" for work that was never stored.
  // Found by a load test on 2026-09-24: 184 submissions accepted, 0 rows written.
  if (p.items.length > 0 && rows.length === 0) {
    const unknown = p.items.map((it) => it.generator_id).filter((v, i, a) => a.indexOf(v) === i).slice(0, 10);
    const msg = "none of the submitted questions could be graded (unknown generator ids: " +
      unknown.join(", ") + "). Nothing was stored. This is a server-side bank mismatch, not your answers.";
    if (submissionId && receiptClaimed) {
      // Release the claim so the student's retry is not told "already done".
      await admin.from("im_submission_receipt").delete().eq("submission_id", submissionId);
    }
    return json({ error: msg, code: "NO_GRADEABLE_ITEMS", submitted: p.items.length }, 422);
  }

  // Partial mismatch is not fatal -- the rest still grades -- but the student and
  // the logs should both be able to see that some items fell through.
  const skipped = p.items.length - rows.length;
  if (skipped > 0) {
    try { console.warn("graded " + rows.length + " of " + p.items.length + " items; " + skipped + " unknown generator id(s)"); } catch (_e) { /* ignore */ }
  }

  if (rows.length) {
    const { error: insErr } = await admin.from("im_exam_attempt").insert(rows);
    if (insErr) return json({ error: "could not save attempt: " + insErr.message }, 500);
  }

  // For a CHAPTER QUIZ (not an exam), record completion in im_chapter_progress so
  // it shows in the student's progress and the gradebook. This was previously
  // never written -- the quiz path only logged attempts -- so reading/quiz
  // completion never registered. exam_id present => it's an exam, skip this.
  if (!p.exam_id && (p.chapter !== undefined && p.chapter !== null)) {
    // Resolve the course to attribute this to: prefer what the client sent,
    // else the student's active enrollment (self-study or a professor course).
    let courseId: string | null = p.course_id ?? null;
    if (!courseId) {
      const { data: enr } = await admin
        .from("im_enrollment")
        .select("course_id")
        .eq("student_id", userId).eq("status", "active")
        .limit(1).maybeSingle();
      courseId = enr ? enr.course_id : null;
    }
    if (courseId) {
      const frac = total > 0 ? (score / total) : 0;
      // ONE statement, server-side (im_76). The old code read quiz_score and
      // quiz_attempts, then wrote them back -- two submissions racing both read
      // the old row and one write was lost, so the attempt counter undercounted
      // and a better score could be overwritten by a worse one. Measured: 12
      // concurrent submissions recorded 3 attempts. GREATEST + an incrementing
      // ON CONFLICT DO UPDATE under the row lock records all 12.
      const { data: prog, error: progErr } = await admin.rpc("im_record_quiz_progress", {
        p_student: userId, p_course: courseId, p_chapter: p.chapter,
        p_frac: frac, p_pass_mark: 0.7,
      });
      if (progErr) {
        // im_76 not applied yet -> fall back to the old path so grading still lands.
        if (String(progErr.message || "").indexOf("function") >= 0) {
          const { data: prior } = await admin
            .from("im_chapter_progress")
            .select("quiz_score, quiz_attempts")
            .eq("student_id", userId).eq("course_id", courseId).eq("chapter", p.chapter)
            .maybeSingle();
          const priorScore = prior && prior.quiz_score !== null && prior.quiz_score !== undefined ? Number(prior.quiz_score) : -1;
          const priorAttempts = prior && prior.quiz_attempts ? Number(prior.quiz_attempts) : 0;
          const keepFrac = Math.max(priorScore, frac);
          await admin.from("im_chapter_progress").upsert({
            student_id: userId, course_id: courseId, chapter: p.chapter,
            reading_done: true, quiz_score: keepFrac, quiz_passed: keepFrac >= 0.7,
            quiz_attempts: priorAttempts + 1, updated_at: nowIso,
          }, { onConflict: "student_id,course_id,chapter" });
        } else {
          const warned = { ok: true, score, total, pending, progress_warning: progErr.message };
          if (submissionId && receiptClaimed) await admin.rpc("im_finish_submission", { p_submission_id: submissionId, p_result: warned });
          return json(warned);
        }
      }
      void prog;
    } else {
      const noCourse = { ok: true, score, total, pending, progress_warning: "no active course to record progress against" };
      if (submissionId && receiptClaimed) await admin.rpc("im_finish_submission", { p_submission_id: submissionId, p_result: noCourse });
      return json(noCourse);
    }
  }

  const out: Record<string, unknown> = { ok: true, score, total, pending };
  if (skipped > 0) { out.skipped = skipped; }
  // Mark the receipt done LAST, once the answers are safely inserted. If this
  // worker dies before here, the claim goes stale after 90s and the student's
  // retry is allowed to grade again rather than being told it already happened.
  if (submissionId && receiptClaimed) await admin.rpc("im_finish_submission", { p_submission_id: submissionId, p_result: out });
  return json(out);
});
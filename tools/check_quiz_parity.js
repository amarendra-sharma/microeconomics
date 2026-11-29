// Checks that the quiz grader (supabase/functions/im-grade-quiz/index.ts) computes
// the same answer as the browser bank (im-generators.js) for the same seed.
// The grader is a hand-port, so this catches drift before it reaches students.
// Fails on any mismatch in the textbook Consumer Choice items (cc8_); reports
// others. Usage, from the repo root:  npm i --no-save esbuild && node tools/check_quiz_parity.js
var fs = require("fs"), path = require("path");
var ROOT = path.join(__dirname, "..");
var ts = fs.readFileSync(path.join(ROOT, "supabase/functions/im-grade-quiz/index.ts"), "utf8");
var a = ts.indexOf("function mulberry32"), b = ts.indexOf("function buildItem");
if (a < 0 || b < 0) { console.error("grader layout changed: cannot find mulberry32 / buildItem"); process.exit(1); }
// TypeScript -> JS with esbuild (CI installs it: npm i --no-save esbuild)
var body = require("esbuild").transformSync(ts.slice(a, b), { loader: "ts" }).code;
var S;
try { S = new Function(body + "\nreturn { GEN: GEN, STATIC: STATIC, mulberry32: mulberry32 };")(); }
catch (e) { console.error("could not load the grader's generator port: " + e.message); process.exit(1); }
var ctx = {}; ctx.window = ctx; ctx.global = ctx;
new Function("window", "global", fs.readFileSync(path.join(ROOT, "im-diagrams.js"), "utf8")).call(ctx, ctx, ctx);
new Function("window", "global", fs.readFileSync(path.join(ROOT, "im-generators.js"), "utf8")).call(ctx, ctx, ctx);
var G = ctx.IMGenerators, list = G.list(), hard = 0, soft = 0, missing = [];
list.forEach(function (it) {
  var id = it.id, isCC = /^cc8_/.test(id);
  if (it.static) {
    var st = S.STATIC[id], js = G.generate(id, 1);
    if (!st) { if (isCC) { hard++; missing.push(id); } return; }
    if (st.kind === "mc" && js.kind === "mc" && st.answer !== js.answer) { if (isCC) { hard++; } else { soft++; } console.log("static answer differs: " + id); }
    return;
  }
  if (!S.GEN[id]) { if (isCC) { hard++; missing.push(id); } return; }
  for (var s = 1; s <= 300; s++) {
    var q, r;
    try { q = G.generate(id, s); r = S.GEN[id](S.mulberry32((s >>> 0) || 1)); }
    catch (e) { if (isCC) { hard++; } else { soft++; } console.log("error in " + id + ": " + e.message); break; }
    if (q.kind === "short") { break; }
    if (Math.abs(Number(q.answer) - Number(r.answer)) > 1e-9) {
      if (isCC) { hard++; } else { soft++; }
      console.log("answer differs: " + id + " seed " + s + " browser=" + q.answer + " grader=" + r.answer);
      break;
    }
  }
});
if (missing.length) { console.log("missing from the grader: " + missing.join(", ")); }
console.log("quiz grader parity: " + hard + " blocking, " + soft + " older-item differences");
if (hard) { process.exit(1); }

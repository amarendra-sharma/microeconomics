/* mn-experiments.js -- MacroNations within-student experiment engine (2026-12-13)
 *
 * Assignment is DETERMINISTIC: arm = f(experiment seed, student id, unit list).
 * Nothing is written when a student is assigned; the same inputs always give the
 * same arm, so assignment can be re-derived (and audited) later from the seed.
 *
 * Balance: for each student the units (chapters / sections / concepts) are put in
 * a seeded random order and arms are dealt round-robin, so every student gets
 * each arm on (as near as possible) the same number of units. Different students
 * get different random orders. This is a within-student, blocked design.
 *
 * Exposure: when a student actually meets an arm, expose() writes ONE row to
 * im_exposure (deduplicated per page load). Analysis uses exposures, not
 * assignments, for "treatment received" and assignments for intent-to-treat.
 *
 * No live experiment => load() returns [] and nothing changes for students.
 */
(function (global) {
  "use strict";

  // 32-bit FNV-1a hash of a string.
  function hash32(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }
  // mulberry32 PRNG.
  function prng(a) {
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Full assignment map {unitKey: arm} for one student.
  function assignAll(exp, studentId, units) {
    var arms = exp.arms || [];
    var keys = units.map(String).slice().sort();       // order-independent input
    var rnd = prng(hash32(String(exp.seed) + "|" + exp.id + "|" + studentId));
    for (var i = keys.length - 1; i > 0; i--) {         // seeded Fisher-Yates
      var j = Math.floor(rnd() * (i + 1));
      var t = keys[i]; keys[i] = keys[j]; keys[j] = t;
    }
    // Random starting arm per student so arm counts balance across students
    // when the number of units is not a multiple of the number of arms.
    var off = Math.floor(rnd() * arms.length);
    var out = {};
    for (var k = 0; k < keys.length; k++) { out[keys[k]] = arms[(k + off) % arms.length]; }
    return out;
  }

  function arm(exp, studentId, unitKey, units) {
    if (!exp || !studentId || !units || !units.length) { return null; }
    var m = assignAll(exp, studentId, units);
    return Object.prototype.hasOwnProperty.call(m, String(unitKey)) ? m[String(unitKey)] : null;
  }

  // Load live experiments for a course (RLS returns only status='live').
  function load(sb, courseId) {
    if (!sb || !courseId) { return Promise.resolve([]); }
    var now = new Date().toISOString();
    return sb.from("im_experiment").select("id,course_id,name,unit,arms,seed,status,starts_at,ends_at")
      .eq("course_id", courseId).eq("status", "live")
      .then(function (r) {
        if (!r || r.error || !r.data) { return []; }
        return r.data.filter(function (e) {
          return (!e.starts_at || e.starts_at <= now) && (!e.ends_at || e.ends_at > now);
        });
      }, function () { return []; });
  }

  var _seen = {};
  function expose(sb, exp, courseId, unitKey, armName, context) {
    if (!sb || !exp || !armName) { return Promise.resolve(null); }
    var k = exp.id + "|" + unitKey + "|" + armName;
    if (_seen[k]) { return Promise.resolve(null); }
    _seen[k] = 1;
    return sb.from("im_exposure").insert({
      experiment_id: exp.id, course_id: courseId || null,
      unit_key: String(unitKey), arm: armName, context: context || null
    }).then(function (r) {
      if (r && r.error) { try { console.warn("mn-exp: exposure not saved: " + r.error.message); } catch (e) {} }
      return r;
    }, function () { return null; });
  }

  global.MNExp = { hash32: hash32, assignAll: assignAll, arm: arm, load: load, expose: expose };
})(typeof window !== "undefined" ? window : this);

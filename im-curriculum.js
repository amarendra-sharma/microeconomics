/* ============================================================================
   im-curriculum.js — which chapter scheme a course follows (Intro Micro portal)

   'v1' (Mankiw numbering): Ch 8 = "Application: The Costs of Taxation".
        Every course that existed before 2026-11-29 (ECON 160-B1/B2 ...) stays
        on v1, exactly as before.
   'v2' (textbook numbering, intro-micro-textbook.html): Ch 8 = Consumer Choice;
        taxes and tariffs are in Ch 6, deadweight loss in Ch 7. Econ 160-01 and
        every course created from now on (im_course.curriculum default 'v2').

   For the course in view (the instructor's selected course, or the student's
   course) this file switches, in place:
     * chapter titles everywhere (CHAPTERS / STUDENT_CHAPTERS),
     * the practice and graded-quiz banks for Ch 6-8 (IMQuiz),
     * question-bank lookups (im_assessment_item 'chapter' reads chapter_v2).
   Loaded after the portal's main script. Safari-safe ES5.
   ========================================================================== */
(function () {
  'use strict';
  if (typeof CHAPTERS === 'undefined' || typeof STUDENT_CHAPTERS === 'undefined' || typeof sb === 'undefined') { return; }

  var V2_TITLES = {
    1: 'The Economic Way of Thinking', 2: 'Thinking Like an Economist', 3: 'Trade & Comparative Advantage',
    4: 'Supply & Demand', 5: 'Elasticity', 6: 'Government in the Market', 7: 'Welfare: Surplus & Efficiency',
    8: 'Consumer Choice', 9: 'Production & Costs', 10: 'Perfect Competition', 11: 'Monopoly',
    12: 'Monopolistic Competition', 13: 'Oligopoly & Game Theory', 14: 'Factor & Labor Markets',
    15: 'Externalities & Public Goods', 16: 'Asymmetric Information', 17: 'Behavioral Economics'
  };
  var V2_MINS = { 6: 34, 7: 28, 8: 30 };
  /* old Ch 8 (taxation) bank items that the textbook files under Ch 6 (revenue);
     the rest of old Ch 8 goes to Ch 7 (deadweight loss). */
  var TO_CH6 = { tax_revenue: 1, ch8_revenue_area_graph: 1, ch8_revenue_calc: 1 };   // same split as im_assessment_item.chapter_v2
  var CC8 = ['cc8_budget_intercept', 'cc8_budget_slope', 'cc8_budget_affordable', 'cc8_budget_shift', 'cc8_budget_graph',
    'cc8_mu_from_tu', 'cc8_mu_per_dollar', 'cc8_equimarginal_shift', 'cc8_optimal_bundle', 'cc8_mrs_value',
    'cc8_tangency_check', 'cc8_effects_direction', 'cc8_budget_def', 'cc8_budget_slope_meaning', 'cc8_income_parallel',
    'cc8_price_pivot', 'cc8_dmu_def', 'cc8_tu_vs_mu', 'cc8_equimarginal_rule', 'cc8_why_per_dollar', 'cc8_ic_def',
    'cc8_ic_higher', 'cc8_ic_no_cross', 'cc8_ic_bowed', 'cc8_mrs_def', 'cc8_tangency_rule', 'cc8_two_routes',
    'cc8_substitution_effect', 'cc8_income_effect', 'cc8_law_of_demand', 'cc8_price_consumption_path',
    'cc8_diamond_water', 'cc8_diamond_surplus', 'cc8_utility_as_if', 'cc8_equimarginal_general'];

  function copyList(a) { var o = [], i, k, r; for (i = 0; i < a.length; i++) { r = {}; for (k in a[i]) { if (a[i].hasOwnProperty(k)) { r[k] = a[i][k]; } } o.push(r); } return o; }
  var V1 = { chapters: copyList(CHAPTERS), student: copyList(STUDENT_CHAPTERS), bank: null };

  function v1Bank() {
    if (V1.bank) { return V1.bank; }
    if (!window.IMQuiz || !IMQuiz.getBank) { return null; }
    V1.bank = { 6: IMQuiz.getBank(6), 7: IMQuiz.getBank(7), 8: IMQuiz.getBank(8) };
    return V1.bank;
  }

  var byCourse = {};      // course id -> 'v1' | 'v2'
  var applied = 'v1';

  function contextCourse() {
    var S = window.State || {};
    var teach = S.role && S.role !== 'student' && S.teachCourseId;
    return (teach ? S.teachCourseId : null) || S.payCourseId || S.selfCourseId || S.teachCourseId || null;
  }
  function current() { var c = contextCourse(); return (c && byCourse[c] === 'v2') ? 'v2' : 'v1'; }

  function replaceInPlace(arr, items) { arr.length = 0; for (var i = 0; i < items.length; i++) { arr.push(items[i]); } }

  function apply(force) {
    var want = current();
    if (want === applied && !force) { return false; }
    var b = v1Bank();
    if (want === 'v2') {
      var ch = copyList(V1.chapters), st = copyList(V1.student), i;
      for (i = 0; i < ch.length; i++) { if (V2_TITLES[ch[i].n]) { ch[i].title = V2_TITLES[ch[i].n]; } }
      for (i = 0; i < st.length; i++) {
        if (V2_TITLES[st[i].n]) { st[i].title = V2_TITLES[st[i].n]; }
        if (V2_MINS[st[i].n]) { st[i].mins = V2_MINS[st[i].n]; }
      }
      replaceInPlace(CHAPTERS, ch); replaceInPlace(STUDENT_CHAPTERS, st);
      if (b) {
        var to6 = [], to7 = [];
        b[8].forEach(function (id) { if (TO_CH6[id]) { to6.push(id); } else { to7.push(id); } });
        IMQuiz.setBank(6, b[6].concat(to6));
        IMQuiz.setBank(7, b[7].concat(to7));
        IMQuiz.setBank(8, CC8.slice());
      }
    } else {
      replaceInPlace(CHAPTERS, copyList(V1.chapters)); replaceInPlace(STUDENT_CHAPTERS, copyList(V1.student));
      if (b) { IMQuiz.setBank(6, b[6].slice()); IMQuiz.setBank(7, b[7].slice()); IMQuiz.setBank(8, b[8].slice()); }
    }
    applied = want;
    return true;
  }

  function load() {
    try {
      sb.from('im_course').select('id,curriculum').then(function (r) {
        if (!r || r.error || !r.data) { return; }
        r.data.forEach(function (c) { byCourse[c.id] = c.curriculum; });
        if (apply() && typeof window.rerenderCurrentView === 'function' && window.State && window.State.user) {
          try { window.rerenderCurrentView(); } catch (e) { /* ignore */ }
        }
      }, function () {});
    } catch (e) { /* ignore */ }
  }
  load();
  try { sb.auth.onAuthStateChange(function (ev) { if (ev === 'SIGNED_IN' || ev === 'INITIAL_SESSION') { load(); } }); } catch (e) { /* ignore */ }

  /* Re-check before anything that shows chapters or starts a quiz. */
  ['rerenderCurrentView', 'renderChapters', 'renderArenas', 'fillPracticeChapters', 'startGradedQuiz',
   'startGradedQuizSoft', 'startGradedQuizCamera', 'openAttBuilder', 'prefetchSelfStudyFlag'].forEach(function (name) {
    var f = window[name];
    if (typeof f !== 'function') { return; }
    window[name] = function () { apply(); return f.apply(this, arguments); };
  });

  /* Question-bank lookups: for a v2 course, 'chapter' on im_assessment_item means
     the textbook chapter (chapter_v2). Rewrites select lists and chapter filters. */
  var origFrom = sb.from.bind(sb);
  sb.from = function (table) {
    var qb = origFrom(table);
    if (table !== 'im_assessment_item' || current() !== 'v2') { return qb; }
    var origSelect = qb.select;
    qb.select = function (cols, opts) {
      if (typeof cols === 'string') {
        cols = cols.split(',').map(function (c) { return c.trim() === 'chapter' ? 'chapter:chapter_v2' : c; }).join(',');
      }
      var fb = origSelect.call(qb, cols, opts);
      ['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte', 'order', 'is'].forEach(function (m) {
        var om = fb[m];
        if (typeof om !== 'function') { return; }
        fb[m] = function (col) {
          var args = Array.prototype.slice.call(arguments);
          if (col === 'chapter') { args[0] = 'chapter_v2'; }
          return om.apply(this, args);
        };
      });
      return fb;
    };
    return qb;
  };

  window.IMCurriculum = { current: current, apply: apply, reload: load, _map: byCourse };
})();

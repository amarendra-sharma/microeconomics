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

  /* Ch 2 graded-quiz bank for the textbook (v2): the textbook's Ch 2 is models, positive vs normative,
     correlation vs causation and counterfactuals. It has no circular flow, factor markets, ceteris paribus,
     economist-as-scientist, micro/macro or PPF-growth material, so those Mankiw items stay v1-only (Dec 18, 2026). */
  var CH2_V2 = ['ppf_opportunity_cost', 'positive_normative', 'ch2_ppf_concept', 'ch2_model_assumptions', 'ch2_ppf_efficiency', 'ch2_ppf_opportunity_bowed', 'ch2_positive_normative_2', 'ch2_economists_disagree', 'ch2_theory_data', 'ch2_ppf_unattainable', 'ch2_ppf_tradeoff_written', 'ch2_written_positive_normative', 'ch2_model_map', 'ch2t_correlation_def', 'ch2t_confounder', 'ch2t_reverse_causation', 'ch2t_selection', 'ch2t_counterfactual_def', 'ch2t_control_group_calc', 'ch2t_compared_to_what', 'ch2t_disagree_values', 'ch2t_written_causation'];

  /* Textbook (v2) courses: bank questions that test material the textbook does not cover are dropped, and
     textbook-based replacements are added (Dec 18, 2026). v1 (Mankiw) courses keep their original banks. */
  /* Second pass (Dec 20): items whose term or claim is not in the matching textbook chapter. */
  var V2_DROP = {ch1_invisible_hand: 1, ch1_marginal_benefit_water: 1, ch6_surplus_consequence: 1, ch8_written_tax_tradeoff: 1, ch11_mr_less_price: 1, ch11_markup_elasticity: 1, ch13_public_goods_link: 1, ch14_factor_linkage: 1, ch14_union: 1, ch14_discrimination: 1, ch15_private_solutions: 1, ch17_bounded_rationality: 1, ch1_productivity: 1, ch1_inflation_money: 1, ch1_phillips_tradeoff: 1, ch1_efficiency_equity: 1, ch1_written_efficiency_equity: 1, ch3_ppf_point_type: 1, ch3_ppf_efficient_point: 1, dwl_tax_size: 1, ch8_dwl_grows_square: 1, ch8_hard_dwl_double: 1, ch8_written_double_tax: 1, ch8_laffer: 1, ch8_revenue_vs_rate: 1, ch11_antitrust: 1, ch11_no_supply_curve: 1, ch13_kinked: 1, ch13_output_effect: 1, ch13_written_oligopoly_output: 1, ch13_oligopoly_price: 1, ch14_superstar: 1, ch14_written_superstar: 1, ch16_political_info: 1, ch16_condorcet: 1, ch16_arrow: 1, ch17_overconfidence: 1, ch17_ultimatum: 1, ch17_confirmation: 1, ch17_gambler: 1, ch17_choice_overload: 1, ch17_fairness_pricing: 1};
  var V2_ADD = {1: ['ch1t_economic_questions', 'ch1t_recession_inside_ppf', 'ch1t_daycare_fine', 'ch1t_rules_of_game', 'ch1t_written_unintended'], 7: ['ch7t_dwl_tax_calc', 'ch7t_revenue_is_transfer', 'ch7t_gains_trade_calc', 'ch7t_tariff_net_loss', 'ch7t_quota_vs_tariff', 'ch7t_written_tax_cost'], 11: ['ch11t_network_effects', 'ch11t_mr_rule'], 13: ['ch13t_credible_threat', 'ch13t_hhi_calc', 'ch13t_contestable', 'ch13t_written_concentration'], 14: ['ch14t_economic_rent_calc', 'ch14t_written_rent'], 16: ['ch16t_screening_calc', 'ch16t_costly_repairs', 'ch16t_online_reputation'], 17: ['ch17t_beta_calc', 'ch17t_loss_averse_bet', 'ch17t_lost_ticket', 'ch17t_default_rate', 'ch17t_experience', 'ch17t_gym_contract']};

  function copyList(a) { var o = [], i, k, r; for (i = 0; i < a.length; i++) { r = {}; for (k in a[i]) { if (a[i].hasOwnProperty(k)) { r[k] = a[i][k]; } } o.push(r); } return o; }
  var V1 = { chapters: copyList(CHAPTERS), student: copyList(STUDENT_CHAPTERS), bank: null };

  function v1Bank() {
    if (V1.bank) { return V1.bank; }
    if (!window.IMQuiz || !IMQuiz.getBank) { return null; }
    V1.bank = {};
    for (var n = 1; n <= 17; n++) { V1.bank[n] = IMQuiz.getBank(n); }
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
        IMQuiz.setBank(2, CH2_V2.slice());
        for (var cn = 1; cn <= 17; cn++) {
          var cur = IMQuiz.getBank(cn), kept = [];
          for (var ci = 0; ci < cur.length; ci++) { if (!V2_DROP[cur[ci]]) { kept.push(cur[ci]); } }
          IMQuiz.setBank(cn, kept.concat(V2_ADD[cn] || []));
        }
      }
    } else {
      replaceInPlace(CHAPTERS, copyList(V1.chapters)); replaceInPlace(STUDENT_CHAPTERS, copyList(V1.student));
      if (b) { for (var rn = 1; rn <= 17; rn++) { if (b[rn]) { IMQuiz.setBank(rn, b[rn].slice()); } } }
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

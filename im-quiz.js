/* ============================================================================
   im-quiz.js  —  student practice & graded-quiz engine for Intro Micro.

   Depends on (must be loaded first):
     * im-diagrams.js   -> global IMDiagrams.render(spec)
     * im-generators.js -> global IMGenerators.generate/grade/list
     * im-backend.js    -> global IMBackend (auth, supabase client) [graded mode]

   TWO MODES
     practice(chapter, mountEl)      ungraded drilling. Generates random items
                                     from the chapter bank, shows immediate
                                     feedback + rationale, logs to im_practice_log.
     quiz(examId, mountEl)           graded, soft-proctored chapter quiz. Draws a
                                     fixed set of items (with per-student seeds),
                                     collects answers, submits to the grading
                                     Edge Function. No answers revealed until
                                     after submit (per policy).

   Answers are NEVER shipped for graded quizzes: the client only holds the seed
   and the generated PROMPT; grading happens server-side by regenerating from
   the seed. For PRACTICE, immediate feedback is fine, so we grade locally with
   IMGenerators.grade (practice is ungraded, so no integrity concern).

   Safari-safe plain JS.
   ============================================================================ */
(function (global) {
  "use strict";

  var doc = global.document;

  function el(tag, attrs, html) {
    var e = doc.createElement(tag);
    if (attrs) { for (var k in attrs) { if (attrs.hasOwnProperty(k)) { e.setAttribute(k, attrs[k]); } } }
    if (html != null) { e.innerHTML = html; }
    return e;
  }
  function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
  function rand32() { return Math.floor(Math.random() * 0xFFFFFFFF) >>> 0; }

  /* which generators + static items belong to each chapter's bank.
     In production this comes from im_bank_items; we keep a local fallback map
     so practice works even before the DB bank is populated. */
  var CH_BANK = {
    1: ['opp_cost_basic', 'marginal_decision', 'ch1_opportunity_cost_def', 'ch1_incentives', 'ch1_written_tradeoff', 'ch1_scarcity', 'ch1_efficiency_equity', 'ch1_rational_margin', 'ch1_sunk_cost', 'ch1_invisible_hand', 'ch1_market_failure', 'ch1_productivity', 'ch1_inflation_money', 'ch1_phillips_tradeoff', 'ch1_gains_trade_principle', 'ch1_opp_cost_college', 'ch1_incentive_unintended', 'ch1_role_of_prices', 'ch1_written_incentive_policy', 'ch1_written_efficiency_equity', 'ch1_specialization', 'ch1_central_planning', 'ch1_govt_property_rights', 'ch1_marginal_benefit_water'],
    2: ['ppf_opportunity_cost', 'positive_normative', 'ch2_ppf_concept', 'ch2_micro_macro', 'ch2_circular_flow', 'ch2_model_assumptions', 'ch2_economist_scientist', 'ch2_ppf_efficiency', 'ch2_ppf_growth', 'ch2_ppf_opportunity_bowed', 'ch2_micro_macro_2', 'ch2_positive_normative_2', 'ch2_economists_disagree', 'ch2_ceteris_paribus_model', 'ch2_theory_data', 'ch2_ppf_unattainable', 'ch2_ppf_tradeoff_written', 'ch2_written_positive_normative', 'ch2_model_map', 'ch2_factor_market'],
    3: ['comparative_advantage', 'opp_cost_table', 'ch3_ppf_oppcost_graph', 'ch3_ppf_point_type', 'ch3_ppf_slope_oppcost', 'ch3_ppf_efficient_point', 'ch3_ppf_tradeoff_graph', 'ch3_absolute_vs_comparative', 'ch3_written_gains_trade', 'ch3_absolute_advantage_def', 'ch3_comparative_def', 'ch3_terms_of_trade', 'ch3_specialization_gain', 'ch3_who_produces_what', 'ch3_import_export', 'ch3_self_sufficiency', 'ch3_opp_cost_reciprocal', 'ch3_both_gain', 'ch3_absolute_both', 'ch3_ca_numeric_hours', 'ch3_ppf_trade_written', 'ch3_written_absolute_vs_comp', 'ch3_trade_not_zero_sum', 'ch3_ca_table_reading', 'ch3_interdependence', 'ch3_hard_ca_trap', 'ch3_hard_terms_trade'],
    4: ['sd_equilibrium', 'sd_equilibrium_graph', 'sd_shift_effect', 'sd_qd_at_price', 'sd_surplus_shortage', 'sd_determinant', 'sd_double_shift', 'sd_equilibrium_price_graph', 'ch4_read_eq_quantity', 'ch4_shift_graph_effect', 'ch4_read_eq_price', 'ch4_law_demand_mc', 'ch4_change_qd_vs_d', 'ch4_written_shortage', 'ch4_ceteris_paribus', 'ch4_normal_inferior', 'ch4_written_shift_vs_move', 'ch4_demand_def', 'ch4_supply_def', 'ch4_substitute_shift', 'ch4_complement_shift', 'ch4_supply_determinant', 'ch4_expectations_demand', 'ch4_equilibrium_def', 'ch4_surplus_price', 'ch4_shortage_price', 'ch4_qd_calc2', 'ch4_equilibrium_calc2', 'ch4_normal_good', 'ch4_written_equilibrium_adjust', 'ch4_hard_shift_scenario', 'ch4_hard_double_shift'],
    5: ['elasticity_midpoint', 'elasticity_classify', 'elasticity_revenue', 'income_elasticity', 'ch5_steep_flat_graph', 'ch5_revenue_box_graph', 'ch5_linear_elasticity_graph', 'ch5_compare_slopes_graph', 'ch5_revenue_interpret_graph', 'ch5_elastic_determinants', 'ch5_written_revenue', 'ch5_elasticity_def', 'ch5_perfectly_inelastic', 'ch5_perfectly_elastic', 'ch5_determinant_necessity', 'ch5_time_horizon', 'ch5_cross_price_substitutes', 'ch5_cross_price_complements', 'ch5_supply_elasticity', 'ch5_total_revenue_inelastic', 'ch5_unit_elastic', 'ch5_midpoint_why', 'ch5_slope_vs_elasticity', 'ch5_income_elastic_luxury', 'ch5_farm_paradox', 'ch5_elasticity_classify_num', 'ch5_written_elasticity_pricing', 'ch5_hard_revenue_decision', 'ch5_hard_cross_elasticity'],
    6: ['ceiling_shortage', 'floor_surplus', 'tax_quantity', 'tax_incidence', 'ch6_tax_buyer_price_graph', 'ch6_floor_surplus_graph2', 'ch6_ceiling_concept', 'ch6_tax_wedge', 'ch6_ceiling_binding', 'ch6_floor_binding', 'ch6_rent_control', 'ch6_min_wage', 'ch6_tax_burden_independent', 'ch6_tax_wedge_concept', 'ch6_shortage_nonprice', 'ch6_surplus_consequence', 'ch6_who_bears_inelastic', 'ch6_subsidy', 'ch6_ceiling_calc', 'ch6_floor_calc', 'ch6_price_control_tradeoff', 'ch6_written_rent_control', 'ch6_written_tax_incidence', 'ch6_shortage_or_surplus', 'ch6_hard_incidence_elastic', 'ch6_hard_min_wage_who'],
    7: ['sd_consumer_surplus', 'sd_producer_surplus', 'sd_total_surplus', 'welfare_efficiency', 'cs_from_wtp', 'ps_from_cost', 'dwl_underproduction', 'wtp_concept', 'ch7_cs_area_graph', 'ch7_total_surplus_graph', 'ch7_ps_area_graph', 'ch7_consumer_surplus_def', 'ch7_written_efficiency', 'ch7_written_surplus_meaning', 'ch7_ps_def', 'ch7_cs_area', 'ch7_ps_area', 'ch7_willingness_to_pay', 'ch7_cost_seller', 'ch7_efficiency_def', 'ch7_equilibrium_efficient', 'ch7_underproduction_loss', 'ch7_overproduction_loss', 'ch7_cs_calc2', 'ch7_ps_calc2', 'ch7_total_surplus_def', 'ch7_price_transfer', 'ch7_written_invisible_hand', 'ch7_hard_efficiency_reason'],
    8: ['tax_dwl', 'tax_revenue', 'dwl_tax_size', 'ch8_dwl_area_graph', 'ch8_dwl_compare_graph', 'ch8_revenue_area_graph', 'ch8_dwl_concept', 'ch8_written_tax_tradeoff', 'ch8_dwl_def', 'ch8_dwl_source', 'ch8_dwl_elasticity', 'ch8_dwl_inelastic_small', 'ch8_laffer', 'ch8_revenue_vs_rate', 'ch8_dwl_grows_square', 'ch8_who_pays_dwl', 'ch8_optimal_tax_base', 'ch8_dwl_calc', 'ch8_revenue_calc', 'ch8_total_surplus_after_tax', 'ch8_tax_incidence_dwl', 'ch8_written_dwl_size', 'ch8_written_double_tax', 'ch8_transfer_vs_loss', 'ch8_hard_dwl_double', 'ch8_hard_tax_base_choice'],
    9: ['marginal_cost_calc', 'average_total_cost', 'fixed_variable_cost', 'mc_atc_relationship', 'ch9_efficient_scale_graph', 'ch9_identify_curve_graph', 'ch9_mc_crosses_atc_graph', 'ch9_avc_below_atc_graph', 'ch9_economies_scale', 'ch9_written_mc_atc', 'ch9_explicit_implicit', 'ch9_economic_vs_accounting_profit', 'ch9_production_function', 'ch9_diminishing_marginal_product', 'ch9_mp_mc_link', 'ch9_fixed_cost_def', 'ch9_avg_fixed_falls', 'ch9_mc_atc_cross', 'ch9_mc_below_atc', 'ch9_efficient_scale', 'ch9_economies_diseconomies', 'ch9_short_run_long_run', 'ch9_mc_calc', 'ch9_atc_calc', 'ch9_written_economic_profit', 'ch9_written_mc_shape', 'ch9_hard_mc_atc_logic', 'ch9_hard_economic_profit'],
    10: ['profit_max_pmc', 'shutdown_decision', 'firm_profit_calc', 'ch10_profit_max_graph', 'ch10_profit_loss_graph', 'ch10_shutdown_graph', 'ch10_zero_profit_graph', 'ch10_firm_demand_graph', 'ch10_pmc_rule', 'ch10_written_shutdown', 'ch10_price_taker', 'ch10_mr_equals_price', 'ch10_profit_max_rule', 'ch10_shutdown_rule', 'ch10_exit_rule', 'ch10_sunk_fixed', 'ch10_supply_curve', 'ch10_zero_profit', 'ch10_entry_effect', 'ch10_pmc_calc', 'ch10_profit_calc2', 'ch10_loss_calc', 'ch10_identical_products', 'ch10_written_shutdown_vs_exit', 'ch10_written_zero_profit', 'ch10_price_equals_minatc', 'ch10_hard_shutdown_numeric', 'ch10_hard_longrun_entry'],
    11: ['ch11_monopoly_quantity', 'ch11_monopoly_price', 'ch11_monopoly_dwl', 'ch11_monopoly_profit', 'ch11_mr_below_demand', 'ch11_source_monopoly', 'ch11_natural_monopoly', 'ch11_price_maker', 'ch11_mr_less_price', 'ch11_profit_max_rule', 'ch11_no_supply_curve', 'ch11_dwl_source', 'ch11_vs_competition', 'ch11_price_discrimination', 'ch11_perfect_pd', 'ch11_regulation', 'ch11_patent_tradeoff', 'ch11_markup_elasticity', 'ch11_numeric_mr', 'ch11_numeric_price', 'ch11_written_dwl', 'ch11_written_price_disc', 'ch11_antitrust', 'ch11_two_effects_calc', 'ch11_welfare_transfer'],
    12: ['ch12_lr_zero_profit', 'ch12_markup', 'ch12_price_vs_mc_graph', 'ch12_excess_capacity_graph', 'ch12_features', 'ch12_differentiation', 'ch12_sr_profit', 'ch12_lr_entry', 'ch12_excess_capacity', 'ch12_markup_price', 'ch12_vs_perfect_comp', 'ch12_advertising_debate', 'ch12_brand_names', 'ch12_variety_benefit', 'ch12_business_stealing', 'ch12_examples', 'ch12_demand_elastic', 'ch12_written_lr', 'ch12_written_advertising', 'ch12_efficient_scale_gap', 'ch12_nonprice_comp', 'ch12_number_products', 'ch12_vs_monopoly', 'ch12_markup_reason', 'ch12_written_efficiency'],
    13: ['ch13_definition', 'ch13_interdependence', 'ch13_collusion', 'ch13_cartel_unstable', 'ch13_prisoners_dilemma', 'ch13_pd_dominant', 'ch13_pd_nash', 'ch13_output_effect', 'ch13_size_effect', 'ch13_repeated_game', 'ch13_antitrust_oligopoly', 'ch13_tit_for_tat', 'ch13_public_goods_link', 'ch13_written_cartel', 'ch13_written_pd', 'ch13_concentration', 'ch13_pd_joint', 'ch13_pd_temptation', 'ch13_dominant_check', 'ch13_oligopoly_price', 'ch13_kinked', 'ch13_collusion_detect', 'ch13_game_advertise', 'ch13_written_oligopoly_output', 'ch13_pd_deviation_gain'],
    14: ['ch14_labor_eq_wage', 'ch14_labor_supply_shift', 'ch14_labor_demand_shift_graph', 'ch14_vmpl_graph', 'ch14_derived_demand', 'ch14_vmpl', 'ch14_vmpl_calc', 'ch14_labor_demand_shift', 'ch14_labor_supply', 'ch14_marginal_product_labor', 'ch14_complementary_inputs', 'ch14_wage_determination', 'ch14_other_factors', 'ch14_factor_linkage', 'ch14_monopsony', 'ch14_human_capital', 'ch14_written_labor_demand', 'ch14_written_wage_gap', 'ch14_supply_shift_wage', 'ch14_compensating_diff', 'ch14_union', 'ch14_capital_return', 'ch14_superstar', 'ch14_discrimination', 'ch14_written_superstar'],
    15: ['ch15_neg_externality_q', 'ch15_pigovian_tax', 'ch15_externality_type', 'ch15_external_cost_total', 'ch15_externality_dwl', 'ch15_definition', 'ch15_negative_over', 'ch15_positive_under', 'ch15_pigovian', 'ch15_subsidy_positive', 'ch15_coase', 'ch15_coase_fails', 'ch15_tradable_permits', 'ch15_tax_vs_permits', 'ch15_command_control', 'ch15_internalize', 'ch15_private_solutions', 'ch15_written_pollution', 'ch15_written_coase', 'ch15_optimal_not_zero', 'ch15_technology_spillover', 'ch15_double_counting', 'ch15_gas_tax', 'ch15_permits_vs_tax_uncertainty', 'ch15_written_optimal_pollution'],
    16: ['ch16_asym_info', 'ch16_adverse_selection', 'ch16_lemons', 'ch16_moral_hazard', 'ch16_signaling', 'ch16_screening', 'ch16_education_signal', 'ch16_warranty_signal', 'ch16_insurance_adverse', 'ch16_deductible', 'ch16_efficiency_wages', 'ch16_written_asym', 'ch16_written_signaling', 'ch16_hidden_char_action', 'ch16_used_car_remedy', 'ch16_insurance_mandate', 'ch16_principal_agent', 'ch16_stock_options', 'ch16_screening_insurance', 'ch16_reputation', 'ch16_political_info', 'ch16_condorcet', 'ch16_arrow', 'ch16_written_lemons', 'ch16_written_moral_hazard'],
    17: ['ch17_definition', 'ch17_bounded_rationality', 'ch17_overconfidence', 'ch17_loss_aversion', 'ch17_endowment', 'ch17_anchoring', 'ch17_framing', 'ch17_time_inconsistency', 'ch17_sunk_cost_fallacy', 'ch17_ultimatum', 'ch17_nudge', 'ch17_mental_accounting', 'ch17_written_biases', 'ch17_written_nudge', 'ch17_availability', 'ch17_confirmation', 'ch17_status_quo', 'ch17_rational_model', 'ch17_gambler', 'ch17_present_bias_saving', 'ch17_commitment', 'ch17_fairness_pricing', 'ch17_choice_overload', 'ch17_written_behavioral_policy', 'ch17_written_loss_aversion']
  };

  /* ---- render a single question into a container -------------------------
     q = generated instance from IMGenerators.generate.
     onAnswer(value) called when the student commits an answer (practice). */
  /* Deterministic per-question permutation of MC option positions, so the
     correct answer isn't always in the same slot. Stable across re-renders
     (derived from the question content), and the radio VALUE stays the original
     index so server grading is unaffected. */
  function imqHash(str) {
    var h = 2166136261, i;
    for (i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = (h * 16777619) >>> 0; }
    return h >>> 0;
  }
  function imqOptionOrder(q) {
    var n = q.options.length, a = [], i;
    for (i = 0; i < n; i++) { a.push(i); }
    var base = (typeof q.seed === "number" && isFinite(q.seed)) ? (q.seed >>> 0) : 0;
    var s = (base ^ imqHash(String(q.id || "") + "|" + String(q.prompt || "") + "|" + q.options.join("~"))) >>> 0;
    if (s === 0) { s = 1; }
    for (var k = n - 1; k > 0; k--) {
      s = (s * 1664525 + 1013904223) >>> 0;
      var j = s % (k + 1);
      var t = a[k]; a[k] = a[j]; a[j] = t;
    }
    return a;
  }

  function renderQuestion(q, container, opts) {
    opts = opts || {};
    container.innerHTML = "";
    var card = el("div", { "class": "imq-card", "style":
      "background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:20px;margin-bottom:16px;" });

    /* difficulty + type badges */
    var meta = el("div", { "style": "display:flex;gap:8px;margin-bottom:10px;font-size:11px;" });
    var diffColor = q.difficulty === "hard" ? "#991b1b" : q.difficulty === "med" ? "#b87408" : "#166534";
    meta.appendChild(el("span", { "style":
      "padding:2px 8px;border-radius:10px;background:" + diffColor + "18;color:" + diffColor + ";font-weight:600;" },
      esc(q.difficulty || "med")));
    meta.appendChild(el("span", { "style":
      "padding:2px 8px;border-radius:10px;background:#0f3d9e14;color:#0f3d9e;font-weight:600;" },
      esc(q.kind === "mc" ? "Multiple choice" : q.kind === "numeric" ? "Numerical" : "Written")));
    if (q.concept) {
      meta.appendChild(el("span", { "style": "padding:2px 8px;color:#64748b;" }, esc(q.concept)));
    }
    card.appendChild(meta);

    /* prompt */
    card.appendChild(el("div", { "style": "font-size:15px;line-height:1.6;color:#0f172a;margin-bottom:14px;" },
      esc(q.prompt)));

    /* diagram (graphical items) */
    if (q.diagramSpec && global.IMDiagrams) {
      var dwrap = el("div", { "style": "max-width:440px;margin:0 auto 16px;" });
      dwrap.innerHTML = global.IMDiagrams.render(q.diagramSpec);
      card.appendChild(dwrap);
    }

    /* answer input area */
    var ansWrap = el("div", { "class": "imq-ans" });
    var getValue = null;

    if (q.kind === "mc") {
      var name = "imq_" + Math.random().toString(36).slice(2);
      var order = imqOptionOrder(q);
      order.forEach(function (origIdx) {
        var optText = q.options[origIdx];
        var row = el("label", { "style":
          "display:flex;align-items:flex-start;gap:10px;padding:11px 13px;border:1px solid #cbd5e1;border-radius:8px;margin-bottom:8px;cursor:pointer;font-size:14px;color:#0f172a;background:#ffffff;" });
        var radio = el("input", { "type": "radio", "name": name, "value": String(origIdx), "style": "margin-top:2px;flex-shrink:0;" });
        var txt = el("span", { "style": "color:#0f172a;line-height:1.5;" }, esc(optText));
        row.appendChild(radio);
        row.appendChild(txt);
        ansWrap.appendChild(row);
      });
      getValue = function () {
        var checked = ansWrap.querySelector("input:checked");
        return checked ? checked.value : null;
      };
    } else if (q.kind === "numeric") {
      var inp = el("input", { "type": "text", "inputmode": "decimal", "placeholder": "Your answer",
        "style": "width:180px;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:15px;" });
      ansWrap.appendChild(inp);
      getValue = function () { return inp.value.trim() === "" ? null : inp.value.trim(); };
    } else { /* short / written */
      var ta = el("textarea", { "rows": "5", "placeholder": "Write your answer\u2026",
        "style": "width:100%;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;font-family:inherit;box-sizing:border-box;" });
      ansWrap.appendChild(ta);
      getValue = function () { return ta.value.trim() === "" ? null : ta.value.trim(); };
    }
    card.appendChild(ansWrap);

    /* action button + feedback slot */
    var fb = el("div", { "style": "margin-top:12px;min-height:1.2em;font-size:14px;" });
    var btn = el("button", { "style":
      "margin-top:12px;padding:9px 18px;border:none;border-radius:8px;background:#0f3d9e;color:#fff;font-weight:600;font-size:14px;cursor:pointer;" },
      opts.buttonLabel || "Check answer");
    btn.addEventListener("click", function () {
      var v = getValue();
      if (v == null) { fb.innerHTML = "<span style='color:#991b1b;'>Please answer first.</span>"; return; }
      if (opts.onAnswer) { opts.onAnswer(v, fb, btn); }
    });
    card.appendChild(btn);
    card.appendChild(fb);
    container.appendChild(card);
    return { getValue: getValue, feedback: fb, button: btn };
  }

  /* ---- PRACTICE MODE ------------------------------------------------------ */
  function practice(chapter, mountEl, cfg) {
    cfg = cfg || {};
    var bank = CH_BANK[chapter] || [];
    if (!bank.length) { mountEl.innerHTML = "<p>No practice questions for this chapter yet.</p>"; return; }
    var G = global.IMGenerators;

    var state = { idx: 0, correct: 0, answered: 0, seen: 0 };
    var total = bank.length;

    /* Draw generators by cycling through a shuffled order so the student sees
       every question in the chapter exactly once. When all have been shown,
       we display a "practice complete" screen instead of looping. */
    var deck = [];
    function shuffleDeck() {
      deck = bank.slice();
      for (var i = deck.length - 1; i > 0; i--) {
        var j = Math.floor(Math.random() * (i + 1));
        var t = deck[i]; deck[i] = deck[j]; deck[j] = t;
      }
    }
    shuffleDeck();
    function nextGenId() {
      return deck.shift();
    }

    function showComplete() {
      var pct = state.answered > 0 ? Math.round((state.correct / state.answered) * 100) : null;
      var nextCh = chapter + 1;
      var hasNext = !!(CH_BANK[nextCh] && CH_BANK[nextCh].length);
      var html = "<div style='background:#f0fdf4;border:1px solid #166534;border-radius:12px;padding:22px;text-align:center;'>" +
        "<div style='font-size:20px;font-weight:800;color:#166534;margin-bottom:8px;'>\u2713 Practice complete</div>" +
        "<div style='color:#334155;font-size:15px;margin-bottom:6px;'>You've worked through all " + total +
        " practice questions for Chapter " + chapter + ".</div>";
      if (pct != null) {
        html += "<div style='color:#64748b;font-size:14px;margin-bottom:16px;'>Your score on graded items: " +
          state.correct + " / " + state.answered + " (" + pct + "%).</div>";
      }
      html += "<div style='display:flex;gap:10px;justify-content:center;flex-wrap:wrap;'>";
      html += "<button id='imqRestart' style='padding:9px 18px;border:1px solid #0f3d9e;border-radius:8px;background:#fff;color:#0f3d9e;font-weight:600;cursor:pointer;'>Practice this chapter again</button>";
      if (hasNext) {
        html += "<button id='imqNextCh' style='padding:9px 18px;border:none;border-radius:8px;background:#166534;color:#fff;font-weight:700;cursor:pointer;'>Go to Chapter " + nextCh + " \u2192</button>";
      }
      html += "</div></div>";
      mountEl.innerHTML = html;
      var rb = mountEl.querySelector("#imqRestart");
      if (rb) { rb.addEventListener("click", function () {
        state.correct = 0; state.answered = 0; state.seen = 0; shuffleDeck(); draw();
      }); }
      var nb = mountEl.querySelector("#imqNextCh");
      if (nb) { nb.addEventListener("click", function () {
        if (cfg.onNextChapter) { cfg.onNextChapter(nextCh); }
        else { practice(nextCh, mountEl, cfg); }
      }); }
    }

    function draw() {
      if (!deck.length) { showComplete(); return; }
      var genId = nextGenId();
      var seed = rand32();
      var q = G.generate(genId, seed);
      if (!q) { return; }
      state.seen++;

      var head = "<div style='display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;'>" +
        "<div style='font-weight:700;color:#0f3d9e;font-size:16px;'>Chapter " + chapter + " \u00b7 Practice</div>" +
        "<div style='color:#64748b;font-size:13px;'>Question " + state.seen + " of " + total +
        " \u00b7 Score: " + state.correct + " / " + state.answered + "</div></div>";
      mountEl.innerHTML = head;
      var qbox = el("div"); mountEl.appendChild(qbox);

      renderQuestion(q, qbox, {
        buttonLabel: "Check answer",
        onAnswer: function (value, fb, btn) {
          btn.disabled = true; btn.style.opacity = "0.5";
          if (q.kind === "short") {
            /* written: no auto-grade in practice; show the rubric as self-check */
            fb.innerHTML = "<div style='background:#f5f0e8;border-radius:8px;padding:12px;color:#0f172a;'>" +
              "<b>Self-check.</b> " + esc(q.rubric || q.rationale || "Compare your answer to the key ideas.") + "</div>";
          } else {
            var res = G.grade(q.id, q.seed, value);
            state.answered++;
            if (res.correct) { state.correct++; }
            var color = res.correct ? "#166534" : "#991b1b";
            var label = res.correct ? "Correct" : "Not quite";
            fb.innerHTML = "<div style='color:" + color + ";font-weight:700;margin-bottom:6px;'>" + label + "</div>" +
              "<div style='color:#334155;'>" + esc(q.rationale || "") + "</div>" +
              (res.correct ? "" : "<div style='color:#64748b;margin-top:4px;'>Correct answer: " + esc(String(res.expected)) + "</div>");
            /* best-effort practice log (ungraded) */
            logPractice(chapter, q, res.correct);
          }
          var moreLeft = deck.length > 0;
          var next = el("button", { "style":
            "margin-top:14px;margin-left:10px;padding:9px 18px;border:1px solid #0f3d9e;border-radius:8px;background:#fff;color:#0f3d9e;font-weight:600;cursor:pointer;" },
            moreLeft ? "Next question \u2192" : "See results \u2192");
          next.addEventListener("click", draw);
          fb.parentNode.appendChild(next);
        }
      });
    }
    draw();
  }

  function logPractice(chapter, q, wasCorrect) {
    /* DISABLED 2026-09 to cut disk-IO writes: this ungraded practice-analytics
       insert was the #2 write source (~4.3k rows) and nothing in the app reads
       it. Re-enable with sampling (e.g. add: if (Math.random() >= 0.1) return;)
       if practice analytics are wanted later. */
    return;
    if (!global.IMBackend || !global.IMBackend.isOnline || !global.IMBackend.isOnline()) { return; }
    try {
      var sb = global.IMBackend._sb ? global.IMBackend._sb() : null;
      if (!sb) { return; }
      global.IMBackend.getSession(function (sess) {
        if (!sess || !sess.user) { return; }
        sb.from("im_practice_log").insert({
          student_id: sess.user.id, chapter: chapter,
          generator_id: q.id, seed: q.seed, was_correct: !!wasCorrect
        }).then(function () {}, function () {});
      });
    } catch (e) { /* practice logging is best-effort */ }
  }

  /* ---- GRADED QUIZ MODE (soft-proctored) ---------------------------------
     Builds a fixed list of items with per-student seeds, collects all answers,
     submits once to the grading Edge Function. Answers are not revealed inline. */
  /* On-screen calculator for graded quizzes and exams (Dec 2026). Proctored quizzes
     forbid phones and other devices, so numeric questions need a calculator inside
     the page. It lives inside the quiz container (never appended to <body>), so the
     proctor does not treat it as injected UI. Arithmetic only: + - x / ( ) and
     decimals, parsed by hand (no eval). */
  function imqCalcEval(s) {
    var t = String(s).replace(/\u00d7/g, "*").replace(/\u00f7/g, "/").replace(/\u2212/g, "-").replace(/\s+/g, "");
    if (!t || !/^[0-9.+\-*\/()]*$/.test(t)) { return null; }
    var pos = 0;
    function peek() { return t.charAt(pos); }
    function num() {
      var st = pos;
      while (/[0-9.]/.test(peek())) { pos++; }
      if (st === pos) { throw new Error("x"); }
      var v = parseFloat(t.slice(st, pos));
      if (isNaN(v)) { throw new Error("x"); }
      return v;
    }
    function factor() {
      var c = peek();
      if (c === "-") { pos++; return -factor(); }
      if (c === "+") { pos++; return factor(); }
      if (c === "(") { pos++; var v = expr(); if (peek() !== ")") { throw new Error("x"); } pos++; return v; }
      return num();
    }
    function term() {
      var v = factor();
      while (peek() === "*" || peek() === "/") { var o = t.charAt(pos++); var r = factor(); v = (o === "*") ? v * r : v / r; }
      return v;
    }
    function expr() {
      var v = term();
      while (peek() === "+" || peek() === "-") { var o = t.charAt(pos++); var r = term(); v = (o === "+") ? v + r : v - r; }
      return v;
    }
    try { var out = expr(); return (pos === t.length && isFinite(out)) ? out : null; } catch (e) { return null; }
  }
  function imqCalculator() {
    var box = el("div", { "class": "imq-calc", "style": "display:none;flex-basis:100%;margin-top:6px;max-width:280px;border:1px solid #cbd5e1;border-radius:10px;padding:10px;background:#f8fafc;" });
    var field = el("input", { "type": "text", "inputmode": "decimal", "autocomplete": "off", "spellcheck": "false", "aria-label": "Calculator",
      "style": "width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #cbd5e1;border-radius:6px;font-size:16px;font-family:monospace;text-align:right;" });
    var res = el("div", { "style": "min-height:20px;text-align:right;font-family:monospace;font-size:14px;color:#0f3d9e;margin:4px 2px 8px;" }, "");
    function fmt(v) { return String(Math.round(v * 1e6) / 1e6); }
    function show() { var v = imqCalcEval(field.value); res.textContent = (field.value && v !== null) ? "= " + fmt(v) : ""; return v; }
    function equals() { var v = show(); if (v !== null) { field.value = fmt(v); show(); } }
    box.appendChild(field); box.appendChild(res);
    var grid = el("div", { "style": "display:grid;grid-template-columns:repeat(4,1fr);gap:6px;" });
    ["7", "8", "9", "\u00f7", "4", "5", "6", "\u00d7", "1", "2", "3", "\u2212", "0", ".", "(", ")", "C", "\u232b", "+", "="].forEach(function (k) {
      var b = el("button", { "type": "button", "style": "padding:9px 0;border:1px solid #cbd5e1;border-radius:6px;font-size:15px;font-weight:600;cursor:pointer;" +
        (k === "=" ? "background:#0f3d9e;color:#fff;" : "background:#fff;color:#0f172a;") }, k);
      b.addEventListener("click", function () {
        if (k === "C") { field.value = ""; }
        else if (k === "\u232b") { field.value = field.value.slice(0, -1); }
        else if (k === "=") { equals(); return; }
        else { field.value += k; }
        show();
      });
      grid.appendChild(b);
    });
    field.addEventListener("input", show);
    field.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); equals(); } });
    box.appendChild(grid);
    box.appendChild(el("div", { "style": "font-size:11px;color:#64748b;margin-top:6px;" }, "Type or tap. Copy the result into your answer and round as the question asks."));
    return box;
  }

  /* One calculator for exam pages, which re-render per question: the same node is
     re-attached each time, so what the student typed survives Next/Previous. */
  var calcWidget = null;
  function calculatorWidget() {
    if (calcWidget) { return calcWidget; }
    var panel = imqCalculator();
    var wrap = el("div", { "class": "imq-calc-wrap", "style": "display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;" });
    var b = el("button", { "type": "button", "style": "padding:8px 16px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;color:#0f172a;font-weight:600;font-size:14px;cursor:pointer;" }, "Calculator");
    b.addEventListener("click", function () { var open = panel.style.display === "none"; panel.style.display = open ? "" : "none"; b.textContent = open ? "Hide calculator" : "Calculator"; });
    wrap.appendChild(b); wrap.appendChild(panel);
    calcWidget = wrap;
    return wrap;
  }
  global.IMQ_HAS_CALC = true;   /* mn-proctor.js then skips its floating calculator */

  function quiz(spec, mountEl, cfg) {
    /* spec supports two shapes:
       (a) chapter quiz:  { chapter, items:[genId, ...], count }
           -> draws count generator ids at random, each with a random seed.
       (b) assembled exam: { title, items:[{generatorId, seed}, ...],
                             timeLimitMinutes, shuffle, proctored }
           -> uses the given items and their FIXED seeds verbatim (so the exam is
              reproducible and every student is graded on what they saw). */
    cfg = cfg || {};
    var G = global.IMGenerators;
    var chapter = spec.chapter;
    var isExam = !!(spec.items && spec.items.length && typeof spec.items[0] === "object");

    var pick = [];
    if (isExam) {
      /* pre-assembled: keep given order unless shuffle requested */
      for (var e = 0; e < spec.items.length; e++) {
        pick.push({ genId: spec.items[e].generatorId, seed: spec.items[e].seed });
      }
      if (spec.shuffle !== false) {
        for (var s = pick.length - 1; s > 0; s--) {
          var sj = Math.floor(Math.random() * (s + 1));
          var st = pick[s]; pick[s] = pick[sj]; pick[sj] = st;
        }
      }
    } else {
      var bank = spec.items || CH_BANK[chapter] || [];
      var count = spec.count || Math.min(5, bank.length);
      var pool = bank.slice();
      for (var i = 0; i < count && pool.length; i++) {
        var j = Math.floor(Math.random() * pool.length);
        pick.push({ genId: pool[j], seed: rand32() });
        pool.splice(j, 1);
      }
    }

    /* A bank id with no generator behind it returns null here. Mapping over it
       threw ("cannot set _genId of null") and the student got an empty quiz with
       no explanation -- one stale name took the whole chapter down. Skip it,
       draw a replacement from the rest of the chapter bank, and say so in the
       console so the gap is findable. */
    var instances = [];
    var missing = [];
    var ii, qq;
    function imqBuild(genId, seed) {
      var q = null;
      try { q = G.generate(genId, seed); } catch (ge) { q = null; }
      if (!q || !q.prompt) { missing.push(genId); return null; }
      q._genId = genId; q._seed = seed;
      return q;
    }
    for (ii = 0; ii < pick.length; ii++) {
      qq = imqBuild(pick[ii].genId, pick[ii].seed);
      if (qq) { instances.push(qq); }
    }
    if (!isExam) {
      var want = spec.count || pick.length;
      while (instances.length < want && pool && pool.length) {
        var rj = Math.floor(Math.random() * pool.length);
        var rid = pool[rj]; pool.splice(rj, 1);
        qq = imqBuild(rid, rand32());
        if (qq) { instances.push(qq); }
      }
    }
    if (missing.length) {
      try { console.warn("IMQuiz: no generator for " + missing.join(", ") + " -- skipped. Fix CH_BANK or im-generators.js."); } catch (ce) {}
    }
    /* Research draw log: report exactly which items this sitting drew, so the
       random assignment of practice to students can be verified later. Best-effort:
       the callback must never block or break the quiz. */
    if (!isExam && instances.length && cfg.onDraw) {
      try {
        cfg.onDraw({
          chapter: chapter,
          bank_size: bank.length,
          drawn: instances.map(function (dq) { return { generator_id: dq._genId, seed: dq._seed }; }),
          skipped: missing.slice(),
          rule: "uniform-without-replacement-v1"
        });
      } catch (de) { /* never block the quiz */ }
    }
    if (!instances.length) {
      mountEl.innerHTML = "<p style='color:#991b1b;'>This chapter's question bank could not be loaded. Please tell your instructor \u2014 nothing has been recorded.</p>";
      return;
    }

    var titleText = isExam ? (spec.title || "Exam") : ("Chapter " + chapter + " Quiz");
    var subText = instances.length + " questions \u00b7 answers are graded after you submit.";
    mountEl.innerHTML = "<div style='font-weight:700;color:#0f3d9e;font-size:18px;margin-bottom:6px;'>" +
      esc(titleText) + "</div><div style='color:#64748b;font-size:13px;margin-bottom:6px;'>" + subText + "</div>";

    /* optional exam timer */
    var timerBox = null, deadline = null, timerId = null;
    if (isExam && spec.timeLimitMinutes) {
      timerBox = el("div", { "style": "display:inline-block;margin-bottom:12px;padding:5px 12px;border-radius:8px;background:#eff4ff;color:#0f3d9e;font-weight:700;font-size:14px;font-variant-numeric:tabular-nums;" });
      mountEl.appendChild(timerBox);
      deadline = Date.now() + spec.timeLimitMinutes * 60000;
    }
    var list = el("div"); mountEl.appendChild(list);

    var inputs = [];
    var qboxes = [];
    instances.forEach(function (q, i) {
      var qbox = el("div"); list.appendChild(qbox);
      /* question number + points on every graded item (quiz and exam) */
      var meta = el("div", { "style": "font-size:12px;color:#94a3b8;font-weight:600;margin-bottom:2px;" },
        "Question " + (i + 1) + " of " + instances.length + (q.points ? "  \u00b7  " + q.points + " pt" + (q.points > 1 ? "s" : "") : ""));
      qbox.appendChild(meta);
      var ctrl = renderQuestion(q, qbox, { buttonLabel: null, onAnswer: null });
      if (ctrl.button) { ctrl.button.style.display = "none"; }
      if (i !== 0) { qbox.style.display = "none"; }
      qboxes.push(qbox);
      inputs.push({ q: q, ctrl: ctrl });
    });

    /* One question at a time, like practice: Back / Next, Submit on the last. */
    var navBtnStyle = "padding:9px 18px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;color:#0f172a;font-weight:600;font-size:14px;cursor:pointer;";
    var cur = 0;
    var nav = el("div", { "style": "display:flex;align-items:center;gap:12px;margin-top:8px;flex-wrap:wrap;" });
    var prevBtn = el("button", { "style": navBtnStyle }, "\u2190 Back");
    var progress = el("div", { "style": "font-size:13px;color:#64748b;font-weight:600;" }, "");
    var nextBtn = el("button", { "style": navBtnStyle }, "Next \u2192");
    var submit = el("button", { "style":
      "padding:11px 26px;border:none;border-radius:8px;background:#166534;color:#fff;font-weight:700;font-size:15px;cursor:pointer;" },
      isExam ? "Submit exam" : "Submit quiz");
    var out = el("div", { "style": "margin-top:16px;" });
    function showCur() {
      var k;
      for (k = 0; k < qboxes.length; k++) { qboxes[k].style.display = (k === cur ? "" : "none"); }
      progress.textContent = "Question " + (cur + 1) + " of " + instances.length;
      prevBtn.style.visibility = (cur === 0 ? "hidden" : "visible");
      nextBtn.style.display = (cur >= instances.length - 1 ? "none" : "");
      submit.style.display = (cur >= instances.length - 1 ? "" : "none");
    }
    prevBtn.addEventListener("click", function () { if (cur > 0) { cur--; showCur(); if (global.scrollTo) { global.scrollTo(0, 0); } } });
    nextBtn.addEventListener("click", function () { if (cur < instances.length - 1) { cur++; showCur(); if (global.scrollTo) { global.scrollTo(0, 0); } } });
    nav.appendChild(prevBtn); nav.appendChild(progress); nav.appendChild(nextBtn);
    var calcPanel = imqCalculator();
    var calcBtn = el("button", { "type": "button", "style": navBtnStyle }, "Calculator");
    calcBtn.addEventListener("click", function () { var open = calcPanel.style.display === "none"; calcPanel.style.display = open ? "" : "none"; calcBtn.textContent = open ? "Hide calculator" : "Calculator"; });
    nav.appendChild(calcBtn); nav.appendChild(calcPanel);

    function doSubmit() {
      if (submit.disabled) { return; }
      var payload = inputs.map(function (row) {
        return { generator_id: row.q._genId, seed: row.q._seed, submitted: row.ctrl.getValue() };
      });
      submit.disabled = true; submit.style.opacity = "0.5"; submit.textContent = "Grading\u2026";
      if (timerId) { clearInterval(timerId); }
      var gradeFn = cfg.gradeExam || gradeQuiz;
      /* mn-submit.js reports progress while it retries. Without this the student
         sees a frozen "Grading..." for up to half a minute and assumes it broke,
         so they reload -- which is exactly when work used to get lost. */
      var onResult = function (result) {
        var label = isExam ? "Exam" : "Quiz";
        if (result && result.ok && !result.offline) {
          var scoreLine = (typeof result.score !== "undefined" && result.score !== null && typeof result.total !== "undefined" && result.total !== null)
            ? ("Score: " + result.score + " / " + result.total + (result.pending ? " (" + result.pending + " written answer(s) pending review)" : ""))
            : "Your answers were recorded \u2014 see My Grades for your score.";
          out.innerHTML = "<div style='background:#f0fdf4;border:1px solid #166534;border-radius:10px;padding:16px;'>" +
            "<div style='font-weight:700;color:#166534;font-size:16px;'>" + label + " submitted \u2713</div>" +
            "<div style='color:#334155;margin-top:6px;'>" + scoreLine + "</div></div>";
          submit.style.display = "none";
        } else if (result && result.offline) {
          var kept = result.draftKey
            ? "Your answers are <b>saved on this device</b> and will not be lost if you close this page \u2014 come back and press <b>Submit</b> again."
            : "Your answers were graded on this device but <b>were not recorded</b>. Check your connection and press <b>Submit</b> again.";
          out.innerHTML = "<div style='background:#fef2f2;border:1px solid #991b1b;border-radius:10px;padding:16px;'>" +
            "<div style='font-weight:700;color:#991b1b;font-size:16px;'>Not recorded yet</div>" +
            "<div style='color:#334155;margin-top:6px;'>" + kept + " Nothing counts until you see the green \u201C" + label + " submitted\u201D confirmation.</div></div>";
          submit.disabled = false; submit.style.opacity = "1"; submit.textContent = "Submit " + label.toLowerCase();
        } else {
          out.innerHTML = "<div style='background:#fef2f2;border:1px solid #991b1b;border-radius:10px;padding:16px;'>" +
            "<div style='font-weight:700;color:#991b1b;font-size:15px;'>Not submitted</div>" +
            "<div style='color:#334155;margin-top:6px;'>" + (result && result.error ? esc(result.error) : "Could not submit \u2014 check your connection and try again.") +
            " Your answers are <b>not saved</b> until you see the green confirmation.</div></div>";
          submit.disabled = false; submit.style.opacity = "1"; submit.textContent = "Submit " + label.toLowerCase();
        }
        if (cfg.onSubmit) { cfg.onSubmit(result); }
      };
      onResult.onStatus = function (st) {
        if (st === "saved") {
          out.innerHTML = "<div style='background:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;padding:12px;'>" +
            "<div style='color:#334155;font-size:13.5px;'>Answers saved on this device. Sending\u2026</div></div>";
        } else if (st === "retrying") {
          out.innerHTML = "<div style='background:#fffbeb;border:1px solid #d97706;border-radius:10px;padding:12px;'>" +
            "<div style='font-weight:600;color:#92400e;font-size:14px;'>Server is busy \u2014 retrying automatically</div>" +
            "<div style='color:#334155;margin-top:4px;font-size:13px;'>Your answers are safe on this device. Please keep this tab open; do not re-take the quiz.</div></div>";
          submit.textContent = "Retrying\u2026";
        }
      };
      gradeFn(isExam ? (spec.examId || spec.title) : chapter, payload, onResult);
    }
    submit.addEventListener("click", doSubmit);

    /* run the timer */
    if (deadline) {
      timerId = setInterval(function () {
        var left = Math.max(0, deadline - Date.now());
        var mm = Math.floor(left / 60000), ss = Math.floor((left % 60000) / 1000);
        timerBox.textContent = "\u23f1 " + mm + ":" + (ss < 10 ? "0" : "") + ss + " remaining";
        if (left <= 0) { clearInterval(timerId); timerBox.textContent = "\u23f1 Time's up \u2014 submitting\u2026"; doSubmit(); }
      }, 1000);
    }
    mountEl.appendChild(nav);
    mountEl.appendChild(submit);
    mountEl.appendChild(out);
    showCur();
  }

  /* submit graded answers to the Edge Function (server regenerates + grades) */
  function gradeQuiz(chapter, payload, cb) {
    if (!global.IMBackend || !global.IMBackend.isOnline || !global.IMBackend.isOnline()) {
      /* OFFLINE fallback: grade locally so the UI still works in dev/preview.
         (Not used in production — real grading is server-side.) */
      var G = global.IMGenerators, score = 0, total = 0, pending = 0;
      payload.forEach(function (p) {
        var r = G.grade(p.generator_id, p.seed, p.submitted);
        if (r.needsAI) { pending++; total += r.points || 0; }
        else { total += (G.generate(p.generator_id, p.seed).points || 1); if (r.correct) { score += r.points; } }
      });
      cb({ ok: true, score: score, total: total, pending: pending, offline: true });
      return;
    }
    global.IMBackend.gradeQuiz
      ? global.IMBackend.gradeQuiz(chapter, payload, cb)
      : cb({ ok: false, error: "Grading endpoint not wired yet." });
  }

  global.IMQuiz = { practice: practice, quiz: quiz, renderQuestion: renderQuestion, setBank: function (ch, ids) { CH_BANK[ch] = ids; },
    getBank: function (ch) { return (CH_BANK[ch] || []).slice(); }, calculatorWidget: calculatorWidget };
})(this);

/**
 * Moteur deterministe de classification (Tier 1 / 2 / 3) et detection d'anomalies
 * (architecture Hybride Fast-Track + Exception-Only) pour PhysioPulse.
 * Calcul 100% local avant tout appel LLM.
 */

export const CONTROLLED_TAGS = Object.freeze([
  "#heat_training",
  "#sauna",
  "#kbox",
  "#imt_emt",
  "#kaatsu",
  "#hypoxie",
  "#scooter",
  "#home_trainer",
  "#jeun",
  "#fort_glucides",
  "#debut_bloc",
  "#fin_bloc",
  "#voyage",
  "#asym_gauche",
  "#douleur_locale",
  "#derive_cardio",
  "#vent_fort"
]);

export const TIER_FIXED_FIELDS = Object.freeze({
  1: Object.freeze(["icu_rpe", "feel", "neuromusc_fat"]),
  2: Object.freeze(["icu_rpe", "feel", "neuromusc_fat", "carb_gh", "gi_comfort"]),
  3: Object.freeze([
    "icu_rpe",
    "feel",
    "neuromusc_fat",
    "carb_gh",
    "gi_comfort",
    "thermal_sens",
    "thermal_comf",
    "pain_flag"
  ])
});

export const MAX_EXCEPTION_QUESTIONS = 2;

function toNumOrNull(val) {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Normalise l'Intensity Factor (Intervals.icu peut renvoyer 0.72 ou 72).
 */
export function normalizeIntensityFactor(rawIf) {
  const n = toNumOrNull(rawIf);
  if (n === null || n < 0) return null;
  return n > 3 ? Number((n / 100).toFixed(3)) : Number(n.toFixed(3));
}

/**
 * Extrait un resume metrique normalise depuis un objet activite Intervals.icu.
 */
export function extractActivityMetrics(activity = {}) {
  if (!activity || typeof activity !== "object") {
    return {
      activity_id: null,
      name: "Seance sans activite",
      type: null,
      start_date_local: null,
      duration_min: null,
      intensity_factor: null,
      tss: null,
      pa_hr_decoupling_pct: null,
      core_temp_max: null,
      w_bal_depletion_pct: null,
      avg_watts: null,
      normalized_watts: null,
      avg_hr: null,
      max_hr: null,
      avg_temp_c: null
    };
  }

  const movingSec = toNumOrNull(activity.moving_time ?? activity.elapsed_time ?? activity.duration_s);
  const duration_min =
    toNumOrNull(activity.duration_min) ??
    (movingSec !== null ? Number((movingSec / 60).toFixed(1)) : null);

  const intensity_factor = normalizeIntensityFactor(
    activity.intensity_factor ?? activity.icu_intensity ?? activity.if
  );

  const tss = toNumOrNull(activity.tss ?? activity.icu_training_load ?? activity.load);

  const pa_hr_decoupling_pct = toNumOrNull(
    activity.pa_hr_decoupling_pct ?? activity.decoupling ?? activity.pa_hr
  );

  const core_temp_max = toNumOrNull(
    activity.core_temp_max ??
      activity.max_core_temperature ??
      activity.core_temperature_max ??
      activity.icu_max_core_temp
  );

  let w_bal_depletion_pct = toNumOrNull(activity.w_bal_depletion_pct);
  if (w_bal_depletion_pct === null) {
    const wPrime = toNumOrNull(activity.icu_w_prime ?? activity.w_prime);
    const wBalMin = toNumOrNull(activity.icu_w_bal_min ?? activity.w_bal_min ?? activity.min_w_bal);
    const maxDepletionJ = toNumOrNull(activity.icu_max_wbal_depletion ?? activity.max_wbal_depletion);
    if (wPrime && wPrime > 0) {
      if (maxDepletionJ !== null) {
        w_bal_depletion_pct = Number(Math.min(100, Math.max(0, (maxDepletionJ / wPrime) * 100)).toFixed(1));
      } else if (wBalMin !== null) {
        w_bal_depletion_pct = Number(Math.min(100, Math.max(0, ((wPrime - wBalMin) / wPrime) * 100)).toFixed(1));
      }
    }
  }

  return {
    activity_id: activity.id ? String(activity.id) : null,
    name: String(activity.name || "Seance"),
    type: activity.type ? String(activity.type) : null,
    start_date_local: activity.start_date_local || activity.start_date || null,
    duration_min,
    intensity_factor,
    tss,
    pa_hr_decoupling_pct,
    core_temp_max,
    w_bal_depletion_pct,
    avg_watts: toNumOrNull(activity.icu_average_watts ?? activity.average_watts),
    normalized_watts: toNumOrNull(activity.icu_weighted_avg_watts ?? activity.weighted_avg_watts),
    avg_hr: toNumOrNull(activity.average_heartrate),
    max_hr: toNumOrNull(activity.max_heartrate),
    avg_temp_c: toNumOrNull(activity.average_temp ?? activity.average_weather_temp)
  };
}

/**
 * Detecte les anomalies objectives declenchant des questions par exception (0 a 2 max).
 */
export function detectDebriefExceptions(metrics = {}, options = {}) {
  const painFlag = options.painFlag === 1 || options.painFlag === true ? 1 : 0;
  const anomalies = [];

  if (metrics.pa_hr_decoupling_pct !== null && metrics.pa_hr_decoupling_pct >= 5) {
    anomalies.push({
      code: "decoupling",
      label: `Pa:Hr ${metrics.pa_hr_decoupling_pct}% >= 5%`
    });
  }

  if (
    (metrics.core_temp_max !== null && metrics.core_temp_max >= 38.4) ||
    (metrics.avg_temp_c !== null && metrics.avg_temp_c >= 27)
  ) {
    const heatTxt =
      metrics.core_temp_max !== null && metrics.core_temp_max >= 38.4
        ? `CORE ${metrics.core_temp_max} C >= 38.4`
        : `Temp ${metrics.avg_temp_c} C >= 27`;
    anomalies.push({
      code: "heat",
      label: heatTxt
    });
  }

  if (metrics.w_bal_depletion_pct !== null && metrics.w_bal_depletion_pct >= 65) {
    anomalies.push({
      code: "wbal",
      label: `W'bal depletion ${metrics.w_bal_depletion_pct}% >= 65%`
    });
  }

  if (
    (metrics.intensity_factor !== null && metrics.intensity_factor >= 0.8) ||
    (metrics.duration_min !== null && metrics.duration_min >= 210) ||
    (metrics.tss !== null && metrics.tss >= 180)
  ) {
    anomalies.push({
      code: "high_load",
      label: "Seance cle / charge elevee"
    });
  }

  if (painFlag === 1) {
    anomalies.push({
      code: "pain",
      label: "Douleur ou asymetrie signalee"
    });
  }

  return anomalies;
}

/**
 * Calcule le palier (1, 2 ou 3), les anomalies Exception-Only et le plafond strict (0 a 2 questions).
 */
export function computeDebriefTier(rawActivity = {}, options = {}) {
  const m =
    rawActivity && "duration_min" in rawActivity && "intensity_factor" in rawActivity
      ? rawActivity
      : extractActivityMetrics(rawActivity);

  const painFlag = options.painFlag === 1 || options.painFlag === true ? 1 : 0;
  const ifVal = m.intensity_factor;
  const dur = m.duration_min;
  const tss = m.tss;
  const dec = m.pa_hr_decoupling_pct;
  const coreMax = m.core_temp_max;
  const wbalDep = m.w_bal_depletion_pct;
  const avgTemp = m.avg_temp_c;

  const heatDetected =
    (coreMax !== null && coreMax >= 38.2) || (avgTemp !== null && avgTemp >= 25);
  const strongWbalDepletion = wbalDep !== null && wbalDep >= 65;

  const reasons = [];
  let tier = 1;

  if (ifVal !== null && ifVal >= 0.8) reasons.push(`IF ${ifVal} >= 0.80`);
  if (dur !== null && dur >= 210) reasons.push(`Duree ${dur} min >= 210`);
  if (tss !== null && tss >= 180) reasons.push(`TSS ${tss} >= 180`);
  if (strongWbalDepletion) reasons.push(`Depletion W'bal ${wbalDep}% >= 65%`);

  if (reasons.length > 0) {
    tier = 3;
  } else {
    if (dur !== null && dur >= 150) reasons.push(`Duree ${dur} min >= 150`);
    if (ifVal !== null && ifVal >= 0.65 && ifVal < 0.8) reasons.push(`IF ${ifVal} dans [0.65, 0.80[`);
    if (coreMax !== null && coreMax >= 38.2) reasons.push(`Tcore max ${coreMax} C >= 38.2`);
    if (dec !== null && dec >= 5) reasons.push(`Decouplage Pa:Hr ${dec}% >= 5%`);

    if (reasons.length > 0) {
      tier = 2;
    } else if (
      (ifVal === null || ifVal < 0.65) &&
      (dur === null || dur < 150) &&
      (tss === null || tss < 90) &&
      (dec === null || dec < 5)
    ) {
      tier = 1;
      reasons.push("Seance facile / recuperation");
    } else {
      tier = 2;
      if (tss !== null && tss >= 90) reasons.push(`TSS ${tss} >= 90`);
    }
  }

  const anomalies = detectDebriefExceptions(m, { painFlag });
  const baseAnomaliesCount = anomalies.filter((a) => a.code !== "pain").length;
  const baseMaxQuestions = Math.min(MAX_EXCEPTION_QUESTIONS, baseAnomaliesCount);
  const max_questions = Math.min(
    MAX_EXCEPTION_QUESTIONS,
    baseMaxQuestions + (painFlag === 1 ? 1 : 0)
  );

  let visible_fields;
  if (tier === 1) {
    visible_fields = [...TIER_FIXED_FIELDS[1]];
  } else if (tier === 2) {
    visible_fields = [...TIER_FIXED_FIELDS[2]];
    if (heatDetected) {
      visible_fields.push("thermal_sens", "thermal_comf");
    }
  } else {
    visible_fields = [...TIER_FIXED_FIELDS[3]];
  }

  if (painFlag === 1 && !visible_fields.includes("pain_flag")) {
    visible_fields.push("pain_flag");
  }

  const tierLabel =
    tier === 1
      ? "Tier 1 · Recup / Facile"
      : tier === 2
        ? "Tier 2 · Volume / Tempo"
        : "Tier 3 · Seance Cle / Charge";

  return {
    tier,
    tier_label: tierLabel,
    base_max_questions: baseMaxQuestions,
    max_questions,
    anomalies,
    pain_override: painFlag === 1,
    heat_detected: heatDetected,
    visible_fields,
    reasons,
    metrics: m
  };
}
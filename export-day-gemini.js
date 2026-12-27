/**
 * Export multi-seances du jour (Pack Markdown 30s + Streams 1 Hz CSV unifie + Presse-papiers)
 * pour injection directe dans le chat Gemini.
 * Zero dependance externe, compatible navigateur mobile (Pixel 7) et tests Node ESM.
 */

import { loadVault } from "./vault.js";
import { resolveIntervalsBaseUrl, buildBasicAuthHeader } from "./debrief-sync.js";

const PROXY_URL_STORAGE_KEY = "PHYSIOPULSE_INTERVALS_PROXY_URL";
const DEFAULT_BUCKET_SEC = 30;
const REQUEST_TIMEOUT_MS = 25000;

export const PRIORITY_STREAM_KEYS = Object.freeze([
  "time",
  "watts",
  "heartrate",
  "cadence",
  "velocity_smooth",
  "altitude",
  "temp",
  "core_temperature",
  "ciq_core_temperature",
  "skin_temperature",
  "ciq_skin_temperature",
  "respiration",
  "tyme_breath_rate",
  "ventilation",
  "minute_ventilation",
  "tidal_volume_min",
  "tyme_minute_volume",
  "tidal_volume",
  "tyme_tidal_volume",
  "dfa_a1",
  "alpha1",
  "dfa_alpha1",
  "w_bal",
  "left_right_balance",
  "torque"
]);

const NATIVE_WELLNESS_KEYS = Object.freeze([
  "id",
  "restingHR",
  "hrv",
  "hrvSDNN",
  "sleepSecs",
  "sleepScore",
  "weight",
  "readiness",
  "soreness",
  "fatigue",
  "stress",
  "mood",
  "vo2max",
  "ctl",
  "atl",
  "rampRate",
  "comments"
]);

const HIGH_PRECISION_KEYS = new Set([
  "core_temperature",
  "ciq_core_temperature",
  "core_temp",
  "skin_temperature",
  "ciq_skin_temperature",
  "skin_temp",
  "temp",
  "dfa_a1",
  "alpha1",
  "dfa_alpha1",
  "velocity_smooth",
  "tidal_volume",
  "tyme_tidal_volume"
]);

function getProxyUrl() {
  try {
    return (globalThis.localStorage?.getItem(PROXY_URL_STORAGE_KEY) || "").trim();
  } catch {
    return "";
  }
}

function formatDateYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function toLocalYmd(activity) {
  const raw = String(activity?.start_date_local || activity?.start_date || "");
  return /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : null;
}

function fmtNum(val, decimals = 1) {
  if (val === null || val === undefined || val === "") return "";
  const n = Number(val);
  if (!Number.isFinite(n)) return "";
  return decimals === 0 ? String(Math.round(n)) : Number(n.toFixed(decimals)).toString();
}

function fmtDuration(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return "-";
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = Math.round(n % 60);
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  return `${m}m${String(s).padStart(2, "0")}s`;
}

function csvEscape(val) {
  if (val === null || val === undefined) return "";
  const str = String(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

/**
 * Requete GET JSON avec timeout AbortController et backoff sur HTTP 429.
 */
export async function fetchIntervalsJson({
  url,
  apiKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
  maxRetries = 2
}) {
  const headers = {
    Authorization: buildBasicAuthHeader(apiKey),
    Accept: "application/json"
  };

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { method: "GET", headers, signal: controller.signal });
      if (res.ok) {
        return await res.json();
      }
      if (res.status === 429 && attempt < maxRetries) {
        const retrySec = Math.max(1, Number(res.headers?.get?.("Retry-After")) || 2);
        await new Promise((r) => setTimeout(r, retrySec * 1000));
        continue;
      }
      if (res.status === 404) {
        return null;
      }
      const err = new Error(`Intervals.icu HTTP ${res.status} sur ${url}`);
      err.status = res.status;
      throw err;
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error(`Timeout (${Math.round(timeoutMs / 1000)} s) lors de la lecture Intervals.icu.`);
      }
      if (attempt >= maxRetries) throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

/**
 * Selectionne toutes les activites appartenant a la date cible (ou a la date de la derniere seance si vide),
 * triees par ordre chronologique croissant.
 */
export function resolveDayActivities(activities = [], targetDate = "") {
  const valid = (Array.isArray(activities) ? activities : []).filter((a) => a && toLocalYmd(a));
  if (valid.length === 0) {
    return { resolvedDate: targetDate || null, dayActivities: [] };
  }

  let resolvedDate = String(targetDate || "").trim();
  if (!resolvedDate) {
    const sortedDesc = [...valid].sort((a, b) =>
      String(b.start_date_local || b.start_date || "").localeCompare(
        String(a.start_date_local || a.start_date || "")
      )
    );
    resolvedDate = toLocalYmd(sortedDesc[0]);
  }

  const dayActivities = valid
    .filter((a) => toLocalYmd(a) === resolvedDate)
    .sort((a, b) =>
      String(a.start_date_local || a.start_date || "").localeCompare(
        String(b.start_date_local || b.start_date || "")
      )
    );

  return { resolvedDate, dayActivities };
}

/**
 * Normalise la reponse /streams Intervals.icu (format tableau [{type, data}] ou objet {watts: [...]}).
 * Ignore les streams non numeriques (ex. latlng 2D) pour garder des colonnes scalaires propres.
 */
export function normalizeStreamsPayload(raw) {
  const streams = {};
  if (!raw) return streams;

  const list = Array.isArray(raw) ? raw : Array.isArray(raw.streams) ? raw.streams : null;
  if (list) {
    for (const item of list) {
      const key = String(item?.type || item?.name || "").trim();
      const data = item?.data;
      if (!key || key === "latlng" || !Array.isArray(data) || data.length === 0) continue;
      if (typeof data.find((v) => v !== null && v !== undefined) === "object") continue;
      streams[key] = data;
    }
    return streams;
  }

  if (typeof raw === "object") {
    for (const [key, data] of Object.entries(raw)) {
      if (key === "latlng" || !Array.isArray(data) || data.length === 0) continue;
      if (typeof data.find((v) => v !== null && v !== undefined) === "object") continue;
      streams[key] = data;
    }
  }
  return streams;
}

/**
 * Trie les colonnes de streams : cles physiologiques prioritaires d'abord, puis capteurs additionnels.
 */
export function orderStreamKeys(keys) {
  const unique = [...new Set(keys)].filter((k) => k && k !== "time");
  const priorityIndex = new Map(PRIORITY_STREAM_KEYS.map((k, idx) => [k, idx]));
  return unique.sort((a, b) => {
    const ia = priorityIndex.has(a) ? priorityIndex.get(a) : 999;
    const ib = priorityIndex.has(b) ? priorityIndex.get(b) : 999;
    if (ia !== ib) return ia - ib;
    return a.localeCompare(b);
  });
}

/**
 * Regroupe les streams 1 Hz en blocs temporels moyennes (defaut 30 s) pour contexte LLM compact.
 */
export function downsampleStreams(streamsMap = {}, bucketSec = DEFAULT_BUCKET_SEC) {
  const cols = orderStreamKeys(Object.keys(streamsMap));
  const timeArr = Array.isArray(streamsMap.time) ? streamsMap.time : null;
  const maxLen = Math.max(
    timeArr ? timeArr.length : 0,
    ...cols.map((k) => (Array.isArray(streamsMap[k]) ? streamsMap[k].length : 0)),
    0
  );

  if (maxLen === 0 || cols.length === 0) {
    return { columns: ["t_s"], rows: [] };
  }

  const safeBucket = Math.max(1, Math.round(Number(bucketSec) || DEFAULT_BUCKET_SEC));
  const buckets = new Map();

  for (let i = 0; i < maxLen; i++) {
    const tVal = timeArr && Number.isFinite(Number(timeArr[i])) ? Number(timeArr[i]) : i;
    const bIdx = Math.floor(tVal / safeBucket);
    let acc = buckets.get(bIdx);
    if (!acc) {
      acc = {
        tStart: bIdx * safeBucket,
        sums: Object.fromEntries(cols.map((c) => [c, 0])),
        counts: Object.fromEntries(cols.map((c) => [c, 0]))
      };
      buckets.set(bIdx, acc);
    }

    for (const c of cols) {
      const rawVal = streamsMap[c]?.[i];
      if (rawVal === null || rawVal === undefined || rawVal === "") continue;
      const n = Number(rawVal);
      if (Number.isFinite(n)) {
        acc.sums[c] += n;
        acc.counts[c] += 1;
      }
    }
  }

  const orderedBuckets = [...buckets.keys()].sort((a, b) => a - b);
  const rows = orderedBuckets.map((bIdx) => {
    const acc = buckets.get(bIdx);
    const row = [String(acc.tStart)];
    for (const c of cols) {
      if (acc.counts[c] === 0) {
        row.push("");
      } else {
        const mean = acc.sums[c] / acc.counts[c];
        const dec = HIGH_PRECISION_KEYS.has(c) ? 2 : 1;
        row.push(fmtNum(mean, dec));
      }
    }
    return row;
  });

  return { columns: ["t_s", ...cols], rows };
}

/**
 * Extrait les champs Wellness natifs et tous les Custom Wellness Fields (convention CamelCase).
 */
export function extractWellnessSummary(wellness = null) {
  if (!wellness || typeof wellness !== "object") return { native: {}, custom: {} };
  const native = {};
  const custom = {};

  for (const key of NATIVE_WELLNESS_KEYS) {
    const v = wellness[key];
    if (v !== null && v !== undefined && v !== "") {
      native[key] = v;
    }
  }

  for (const [key, val] of Object.entries(wellness)) {
    if (/^[A-Z][A-Za-z0-9_]*$/.test(key) && val !== null && val !== undefined && val !== "") {
      custom[key] = val;
    }
  }

  return { native, custom };
}

/**
 * Construit le Pack Markdown complet de la journee (pret a uploader ou coller dans Gemini).
 * Garantit l'absence totale de cle API.
 */
export function buildGeminiDayMarkdown({
  date,
  athleteConfig = {},
  wellness = null,
  sessions = [],
  bucketSec = DEFAULT_BUCKET_SEC
}) {
  const lines = [];
  const cp = athleteConfig.CP_WATTS ?? "-";
  const wPrime = athleteConfig.W_PRIME_J ?? "-";

  lines.push(`# Export PhysioPulse — Journee du ${date || "inconnue"}`);
  lines.push("");
  lines.push(`- **Seances incluses :** ${sessions.length}`);
  lines.push(`- **Modele CP / W' :** CP = ${cp} W | W' = ${wPrime} J`);
  lines.push(`- **Resolution serie embarquee :** blocs moyennes de ${bucketSec} s (CSV 1 Hz brut disponible separement)`);
  lines.push("");

  // 1. Wellness du jour
  const wSummary = extractWellnessSummary(wellness);
  lines.push("## 1. Wellness & Biometrie du jour");
  if (Object.keys(wSummary.native).length === 0 && Object.keys(wSummary.custom).length === 0) {
    lines.push("_Aucune donnee Wellness recuperee pour cette date._");
  } else {
    if (Object.keys(wSummary.native).length > 0) {
      const n = wSummary.native;
      const parts = [];
      if (n.restingHR !== undefined) parts.push(`FC repos: ${n.restingHR} bpm`);
      if (n.hrv !== undefined) parts.push(`HRV (rMSSD): ${n.hrv} ms`);
      if (n.hrvSDNN !== undefined) parts.push(`SDNN: ${n.hrvSDNN} ms`);
      if (n.sleepSecs !== undefined) parts.push(`Sommeil: ${fmtDuration(n.sleepSecs)}`);
      if (n.sleepScore !== undefined) parts.push(`Score sommeil: ${n.sleepScore}`);
      if (n.weight !== undefined) parts.push(`Poids: ${n.weight} kg`);
      if (n.ctl !== undefined || n.atl !== undefined) parts.push(`CTL/ATL: ${fmtNum(n.ctl, 1)} / ${fmtNum(n.atl, 1)}`);
      if (n.readiness !== undefined) parts.push(`Readiness: ${n.readiness}`);
      if (n.fatigue !== undefined) parts.push(`Fatigue: ${n.fatigue}`);
      if (n.soreness !== undefined) parts.push(`Courbatures: ${n.soreness}`);
      if (n.stress !== undefined) parts.push(`Stress: ${n.stress}`);
      lines.push(`- **Natifs :** ${parts.join(" | ") || JSON.stringify(n)}`);
      if (n.comments) lines.push(`- **Notes Wellness :** ${String(n.comments).trim()}`);
    }
    if (Object.keys(wSummary.custom).length > 0) {
      const customParts = Object.entries(wSummary.custom).map(([k, v]) => `${k}: ${v}`);
      lines.push(`- **Custom Fields :** ${customParts.join(" | ")}`);
    }
  }
  lines.push("");

  // 2. Synthese multi-seances
  lines.push("## 2. Resume des activites du jour");
  lines.push("| # | ID | Activite | Type | Duree | IF | TSS | P moy / NP (W) | FC moy / max | Pa:Hr (%) | RPE / Feel |");
  lines.push("| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |");
  sessions.forEach((s, idx) => {
    const a = s.activity || {};
    const ifRaw = a.icu_intensity ?? a.intensity_factor;
    const ifStr = Number.isFinite(Number(ifRaw))
      ? (Number(ifRaw) > 3 ? (Number(ifRaw) / 100).toFixed(2) : Number(ifRaw).toFixed(2))
      : "-";
    const pMoy = fmtNum(a.icu_average_watts ?? a.average_watts, 0) || "-";
    const pNp = fmtNum(a.icu_weighted_avg_watts ?? a.weighted_avg_watts, 0) || "-";
    const hrMoy = fmtNum(a.average_heartrate, 0) || "-";
    const hrMax = fmtNum(a.max_heartrate, 0) || "-";
    const dec = fmtNum(a.decoupling, 1) || "-";
    const rpe = a.icu_rpe ?? "-";
    const feel = a.feel ?? "-";
    lines.push(
      `| ${idx + 1} | ${a.id || "-"} | ${String(a.name || "Seance").replaceAll("|", "/")} | ${a.type || "-"} | ${fmtDuration(a.moving_time ?? a.elapsed_time)} | ${ifStr} | ${fmtNum(a.icu_training_load ?? a.load, 0) || "-"} | ${pMoy} / ${pNp} | ${hrMoy} / ${hrMax} | ${dec} | ${rpe} / ${feel} |`
    );
  });
  lines.push("");

  // 3. Detail par seance (Debrief, Intervalles, Serie downsampled)
  sessions.forEach((s, idx) => {
    const a = s.activity || {};
    lines.push(`---`);
    lines.push(`## 3.${idx + 1} ${a.name || "Seance"} (\`${a.id || "local"}\`)`);
    lines.push(`- **Debut local :** ${a.start_date_local || "-"} | **Distance :** ${fmtNum((Number(a.distance) || 0) / 1000, 2) || "0"} km | **D+ :** ${fmtNum(a.total_elevation_gain, 0) || "0"} m`);

    const extraMetrics = [];
    if (a.icu_efficiency_factor != null) extraMetrics.push(`EF: ${fmtNum(a.icu_efficiency_factor, 2)}`);
    if (a.average_cadence != null) extraMetrics.push(`Cadence: ${fmtNum(a.average_cadence, 0)} rpm`);
    if (a.average_temp != null) extraMetrics.push(`Temp amb: ${fmtNum(a.average_temp, 1)} C`);
    if (a.max_core_temperature != null || a.core_temp_max != null) {
      extraMetrics.push(`CORE max: ${fmtNum(a.max_core_temperature ?? a.core_temp_max, 2)} C`);
    }
    if (a.icu_max_wbal_depletion != null) extraMetrics.push(`W'bal depl max: ${fmtNum(a.icu_max_wbal_depletion, 0)} J`);
    if (Array.isArray(a.tags) && a.tags.length > 0) extraMetrics.push(`Tags: ${a.tags.join(" ")}`);
    if (extraMetrics.length > 0) {
      lines.push(`- **Metriques complementaires :** ${extraMetrics.join(" | ")}`);
    }

    if (a.description && String(a.description).trim()) {
      lines.push("");
      lines.push("### Notes & Debrief");
      lines.push("```text");
      lines.push(String(a.description).trim());
      lines.push("```");
    }

    const intervals = Array.isArray(a.icu_intervals) ? a.icu_intervals : [];
    if (intervals.length > 0) {
      lines.push("");
      lines.push("### Intervalles detectes");
      lines.push("| # | Type | Label | Duree | P moy (W) | FC moy | Cad | Decouplage (%) |");
      lines.push("| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |");
      intervals.forEach((iv, i) => {
        lines.push(
          `| ${i + 1} | ${iv.type || "-"} | ${String(iv.label || "-").replaceAll("|", "/")} | ${fmtDuration(iv.moving_time ?? iv.elapsed_time)} | ${fmtNum(iv.average_watts, 0) || "-"} | ${fmtNum(iv.average_heartrate, 0) || "-"} | ${fmtNum(iv.average_cadence, 0) || "-"} | ${fmtNum(iv.decoupling, 1) || "-"} |`
        );
      });
    }

    const ds = downsampleStreams(s.streams || {}, bucketSec);
    if (ds.rows.length > 0) {
      lines.push("");
      lines.push(`### Serie temporelle (${bucketSec} s, ${ds.rows.length} blocs)`);
      lines.push("```csv");
      lines.push(ds.columns.join(","));
      for (const row of ds.rows) {
        lines.push(row.join(","));
      }
      lines.push("```");
    } else {
      lines.push("");
      lines.push("_Aucun stream temporel disponible pour cette activite._");
    }
    lines.push("");
  });

  return lines.join("\n");
}

/**
 * Construit un fichier CSV 1 Hz unique regroupant toutes les seances du jour.
 * Evite les blocages de telechargements multiples sur Chrome/Brave Android.
 */
export function buildUnified1HzCsv(sessions = []) {
  const allStreamKeys = [];
  for (const s of sessions) {
    for (const k of Object.keys(s.streams || {})) {
      allStreamKeys.push(k);
    }
  }
  const cols = orderStreamKeys(allStreamKeys);
  const header = ["session_index", "activity_id", "activity_name", "time_s", ...cols];
  const lines = [header.join(",")];

  sessions.forEach((s, idx) => {
    const a = s.activity || {};
    const streams = s.streams || {};
    const timeArr = Array.isArray(streams.time) ? streams.time : null;
    const maxLen = Math.max(
      timeArr ? timeArr.length : 0,
      ...cols.map((c) => (Array.isArray(streams[c]) ? streams[c].length : 0)),
      0
    );

    const sid = csvEscape(a.id || `session_${idx + 1}`);
    const sname = csvEscape(a.name || "Seance");

    for (let i = 0; i < maxLen; i++) {
      const tVal = timeArr && timeArr[i] !== null && timeArr[i] !== undefined ? timeArr[i] : i;
      const row = [String(idx + 1), sid, sname, String(tVal)];
      for (const c of cols) {
        const val = streams[c]?.[i];
        row.push(val === null || val === undefined ? "" : String(val));
      }
      lines.push(row.join(","));
    }
  });

  return lines.join("\n") + "\n";
}

/**
 * Recupere le bundle complet d'une journee depuis Intervals.icu (Wellness + Activites + Intervalles + Streams).
 */
export async function fetchDayExportBundle({
  athleteId,
  apiKey,
  targetDate = "",
  proxyUrl = "",
  includeStreams = true,
  allowEmpty = false,
  fetchImpl = globalThis.fetch
}) {
  const baseUrl = resolveIntervalsBaseUrl(proxyUrl);
  const aid = encodeURIComponent(String(athleteId || "0").trim() || "0");
  const cleanDate = String(targetDate || "").trim();

  let listUrl;
  if (cleanDate) {
    listUrl = `${baseUrl}/athlete/${aid}/activities?oldest=${cleanDate}&newest=${cleanDate}`;
  } else {
    const now = new Date();
    const oldest = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
    listUrl = `${baseUrl}/athlete/${aid}/activities?oldest=${formatDateYmd(oldest)}&newest=${formatDateYmd(now)}`;
  }

  const rawList = await fetchIntervalsJson({ url: listUrl, apiKey, fetchImpl });
  const { resolvedDate, dayActivities } = resolveDayActivities(rawList || [], cleanDate);

  if (!resolvedDate || (dayActivities.length === 0 && !allowEmpty)) {
    throw new Error(
      cleanDate
        ? `Aucune activite trouvee sur Intervals.icu pour le ${cleanDate}.`
        : "Aucune activite recente trouvee sur les 14 derniers jours."
    );
  }

  const wellnessPromise = fetchIntervalsJson({
    url: `${baseUrl}/athlete/${aid}/wellness/${encodeURIComponent(resolvedDate)}`,
    apiKey,
    fetchImpl
  }).catch(() => null);

  const sessionsPromises = dayActivities.map(async (act) => {
    const actId = encodeURIComponent(String(act.id));
    const detail =
      (await fetchIntervalsJson({
        url: `${baseUrl}/activity/${actId}?intervals=true`,
        apiKey,
        fetchImpl
      }).catch(() => null)) || act;

    let streams = {};
    if (includeStreams) {
      // Alignement intervals_client.js : /streams sans .json ni filtre types (evite HTTP 422 et inclut TymeWear/CORE)
      const rawStreams = await fetchIntervalsJson({
        url: `${baseUrl}/activity/${actId}/streams`,
        apiKey,
        fetchImpl
      }).catch(() => null);
      streams = normalizeStreamsPayload(rawStreams);
    }

    return { activity: detail, streams };
  });

  const [wellness, sessions] = await Promise.all([wellnessPromise, Promise.all(sessionsPromises)]);
  return { date: resolvedDate, wellness, sessions };
}

/**
 * Declenche un telechargement fichier propre cote navigateur.
 */
export function triggerFileDownload(filename, content, mimeType = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/**
 * Controleur UI leger branche sur #btn-export-gemini-toggle et #export-gemini-panel.
 */
export function initExportDayModule() {
  const toggleBtn = document.getElementById("btn-export-gemini-toggle");
  const panel = document.getElementById("export-gemini-panel");
  const mdBtn = document.getElementById("btn-export-gemini-md");
  const csvBtn = document.getElementById("btn-export-gemini-csv");
  const copyBtn = document.getElementById("btn-export-gemini-copy");
  const statusEl = document.getElementById("export-gemini-status");
  const dateInput = document.getElementById("input-target-date");

  if (!toggleBtn || !panel) return;

  let busy = false;

  const setStatus = (msg, tone = "info") => {
    if (!statusEl) return;
    if (!msg) {
      statusEl.hidden = true;
      statusEl.textContent = "";
      statusEl.className = "export-gemini-status";
      return;
    }
    statusEl.hidden = false;
    statusEl.className = `export-gemini-status is-${tone}`;
    statusEl.textContent = msg;
  };

  const setButtonsDisabled = (disabled) => {
    if (mdBtn) mdBtn.disabled = disabled;
    if (csvBtn) csvBtn.disabled = disabled;
    if (copyBtn) copyBtn.disabled = disabled;
  };

  const runExport = async (mode) => {
    if (busy) return;
    const vault = loadVault();
    if (!vault.INTERVALS_API_KEY) {
      setStatus("Cle INTERVALS_API_KEY manquante dans le coffre-fort.", "crit");
      return;
    }

    busy = true;
    setButtonsDisabled(true);
    const targetDate = (dateInput?.value || "").trim();
    setStatus(
      `Recuperation Intervals.icu (${targetDate || "derniere journee"})...`,
      "info"
    );

    try {
      const bundle = await fetchDayExportBundle({
        athleteId: vault.INTERVALS_ATHLETE_ID,
        apiKey: vault.INTERVALS_API_KEY,
        targetDate,
        proxyUrl: getProxyUrl(),
        includeStreams: true
      });

      const countTxt = `${bundle.sessions.length} seance(s) du ${bundle.date}`;

      if (mode === "md" || mode === "copy") {
        const md = buildGeminiDayMarkdown({
          date: bundle.date,
          athleteConfig: { CP_WATTS: vault.CP_WATTS, W_PRIME_J: vault.W_PRIME_J },
          wellness: bundle.wellness,
          sessions: bundle.sessions,
          bucketSec: DEFAULT_BUCKET_SEC
        });

        if (mode === "md") {
          triggerFileDownload(
            `physiopulse-gemini-${bundle.date}.md`,
            md,
            "text/markdown;charset=utf-8"
          );
          setStatus(`Pack Markdown telecharge (${countTxt}, ${(md.length / 1024).toFixed(1)} Ko).`, "ok");
        } else {
          await navigator.clipboard.writeText(md);
          setStatus(`Pack copie dans le presse-papiers (${countTxt}) — collez dans Gemini.`, "ok");
        }
      } else if (mode === "csv") {
        const csv = buildUnified1HzCsv(bundle.sessions);
        triggerFileDownload(
          `physiopulse-1hz-${bundle.date}.csv`,
          csv,
          "text/csv;charset=utf-8"
        );
        setStatus(`CSV 1 Hz telecharge (${countTxt}, ${(csv.length / 1024).toFixed(1)} Ko).`, "ok");
      }
    } catch (err) {
      setStatus(`Echec export : ${err.message}`, "crit");
    } finally {
      busy = false;
      setButtonsDisabled(false);
    }
  };

  toggleBtn.addEventListener("click", () => {
    const nextHidden = !panel.hidden;
    panel.hidden = nextHidden;
    toggleBtn.setAttribute("aria-expanded", String(!nextHidden));
  });

  mdBtn?.addEventListener("click", () => runExport("md"));
  csvBtn?.addEventListener("click", () => runExport("csv"));
  copyBtn?.addEventListener("click", () => runExport("copy"));
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initExportDayModule, { once: true });
  } else {
    initExportDayModule();
  }
}

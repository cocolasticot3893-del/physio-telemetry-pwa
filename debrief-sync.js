/**
 * Synchronisation hybride Intervals.icu pour le module Post-Sortie PhysioPulse.
 * - Lecture activite cible (latest ou activity_id)
 * - Construction idempotente du bloc description ---PHYSIOPLUS_DEBIEF_V1---
 * - PUT /api/v1/activity/{id} avec Basic Auth, fusion tags, Custom Fields optionnels + fallback 400
 * - Support optionnel intervalsProxyUrl + diagnostics CORS / 401 / 403 / 400 / offline
 */

export const DEBRIEF_BLOCK_START = "---PHYSIOPLUS_DEBIEF_V1---";
export const DEBRIEF_BLOCK_END = "---END_PHYSIOPLUS_DEBIEF_V1---";

export const CUSTOM_ACTIVITY_FIELDS = Object.freeze([
  "rpe_session",
  "thermal_sens",
  "thermal_comf",
  "gi_comfort",
  "carb_gh",
  "neuromusc_fat",
  "pain_flag"
]);

const DEFAULT_INTERVALS_API_BASE = "https://intervals.icu/api/v1";
const RECENT_ACTIVITY_WINDOW_MS = 6 * 60 * 60 * 1000; // 6 heures

export function resolveIntervalsBaseUrl(proxyUrl = "") {
  const clean = String(proxyUrl || "").trim().replace(/\/+$/, "");
  if (!clean) return DEFAULT_INTERVALS_API_BASE;
  return clean.endsWith("/api/v1") ? clean : `${clean}/api/v1`;
}

export function buildBasicAuthHeader(apiKey) {
  const cleanKey = String(apiKey || "").trim();
  if (!cleanKey) {
    throw new Error("Cle API Intervals.icu manquante dans le coffre-fort.");
  }
  const encoded = typeof btoa === "function"
    ? btoa(`API_KEY:${cleanKey}`)
    : Buffer.from(`API_KEY:${cleanKey}`, "utf8").toString("base64");
  return `Basic ${encoded}`;
}

/**
 * Fusionne et deduplique les tags existants avec les nouveaux tags du debrief.
 */
export function mergeDeduplicatedTags(existingTags = [], newTags = []) {
  const seen = new Set();
  const result = [];
  for (const raw of [...(Array.isArray(existingTags) ? existingTags : []), ...(Array.isArray(newTags) ? newTags : [])]) {
    const clean = String(raw || "").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(clean);
    }
  }
  return result;
}

/**
 * Construit le resume humain lisible + le bloc JSON compact delimite.
 */
export function formatDebriefBlock(debriefData) {
  const fixed = debriefData?.fixed || {};
  const tags = Array.isArray(debriefData?.tags) ? debriefData.tags : [];
  const adaptiveQa = Array.isArray(debriefData?.adaptive_qa) ? debriefData.adaptive_qa : [];

  const summaryParts = [];
  if (fixed.rpe_session !== null && fixed.rpe_session !== undefined) summaryParts.push(`RPE ${fixed.rpe_session}/10`);
  if (fixed.feel !== null && fixed.feel !== undefined) summaryParts.push(`Ressenti ${fixed.feel}/5`);
  if (fixed.neuromusc_fat !== null && fixed.neuromusc_fat !== undefined) summaryParts.push(`Fatigue NM ${fixed.neuromusc_fat}/5`);
  if (fixed.carb_gh !== null && fixed.carb_gh !== undefined) summaryParts.push(`Glucides ${fixed.carb_gh} g/h`);
  if (fixed.gi_comfort !== null && fixed.gi_comfort !== undefined) summaryParts.push(`GI ${fixed.gi_comfort}/5`);
  if (fixed.thermal_sens !== null && fixed.thermal_sens !== undefined) summaryParts.push(`Thermique ${fixed.thermal_sens}/${fixed.thermal_comf ?? "?"}`);
  if (fixed.pain_flag === 1) summaryParts.push("Alerte douleur/gene");

  const humanLines = [
    `[Debrief Post-Sortie · Tier ${debriefData?.tier ?? 1}] ${summaryParts.join(" | ") || "Resume enregistre"}`
  ];
  if (debriefData?.transcript) {
    humanLines.push(String(debriefData.transcript).trim());
  }
  if (adaptiveQa.length > 0) {
    for (const qa of adaptiveQa) {
      if (qa?.question && qa?.answer) {
        humanLines.push(`- ${qa.question} -> ${qa.answer}`);
      }
    }
  }
  if (tags.length > 0) {
    humanLines.push(`Tags : ${tags.join(" ")}`);
  }

  const compactJson = JSON.stringify({
    version: 1,
    recorded_at: debriefData?.recorded_at || new Date().toISOString(),
    tier: debriefData?.tier ?? 1,
    transcript: String(debriefData?.transcript || "").trim(),
    fixed,
    tags,
    adaptive_qa: adaptiveQa
  });

  return `${DEBRIEF_BLOCK_START}\n${humanLines.join("\n")}\n${compactJson}\n${DEBRIEF_BLOCK_END}`;
}

/**
 * Fusion idempotente du bloc debrief dans la description existante :
 * - Conserve les notes utilisateur hors bloc.
 * - Remplace proprement tout ancien bloc ---PHYSIOPLUS_DEBIEF_V1--- ... ---END_PHYSIOPLUS_DEBIEF_V1---.
 */
export function mergeDebriefDescription(existingDescription = "", debriefData = {}) {
  const existing = String(existingDescription || "");
  const block = formatDebriefBlock(debriefData);

  const escapedStart = DEBRIEF_BLOCK_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedEnd = DEBRIEF_BLOCK_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const blockRegex = new RegExp(`${escapedStart}[\\s\\S]*?${escapedEnd}`, "g");

  if (blockRegex.test(existing)) {
    const cleaned = existing.replace(blockRegex, "").trim();
    return cleaned ? `${cleaned}\n\n${block}` : block;
  }

  const trimmed = existing.trim();
  return trimmed ? `${trimmed}\n\n${block}` : block;
}

/**
 * Construit le payload PUT /api/v1/activity/{activity_id}.
 */
export function buildIntervalsPutPayload({
  existingActivity = {},
  debriefData = {},
  includeCustomFields = true
}) {
  const fixed = debriefData?.fixed || {};
  const payload = {};

  if (fixed.rpe_session !== null && fixed.rpe_session !== undefined && Number.isFinite(Number(fixed.rpe_session))) {
    payload.icu_rpe = Number(fixed.rpe_session);
  }
  if (fixed.feel !== null && fixed.feel !== undefined && Number.isFinite(Number(fixed.feel))) {
    payload.feel = Math.round(Number(fixed.feel));
  }

  const mergedTags = mergeDeduplicatedTags(existingActivity?.tags, debriefData?.tags);
  if (mergedTags.length > 0) {
    payload.tags = mergedTags;
  }

  payload.description = mergeDebriefDescription(existingActivity?.description || "", debriefData);

  if (includeCustomFields) {
    for (const field of CUSTOM_ACTIVITY_FIELDS) {
      const val = fixed[field];
      if (val !== null && val !== undefined && val !== "" && Number.isFinite(Number(val))) {
        payload[field] = Number(val);
      }
    }
  }

  return payload;
}

/**
 * Diagnostique une erreur HTTP ou reseau sur Intervals.icu.
 */
export function classifySyncError(error, status = null) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return {
      code: "offline",
      message: "Hors-ligne : debrief sauvegarde localement (pending_sync). Synchronisez des le retour reseau."
    };
  }
  if (status === 401) {
    return {
      code: "401",
      message: "HTTP 401 Non autorise : verifiez INTERVALS_API_KEY dans le coffre-fort."
    };
  }
  if (status === 403) {
    return {
      code: "403",
      message: "HTTP 403 Interdit : la cle API n'a pas les droits d'ecriture sur cette activite."
    };
  }
  if (status === 400) {
    return {
      code: "400",
      message: "HTTP 400 Requete invalide : verifiez les champs envoyes ou desactivez les Custom Fields."
    };
  }
  const msg = String(error?.message || "");
  if (error instanceof TypeError || /failed to fetch|networkerror|cors|load failed/i.test(msg)) {
    return {
      code: "CORS",
      message: "Blocage CORS ou reseau sur PUT Intervals.icu : configurez intervalsProxyUrl ou utilisez 'Copier le bloc description'."
    };
  }
  return {
    code: status ? String(status) : "network",
    message: msg || "Erreur reseau inconnue lors de la synchronisation Intervals.icu."
  };
}

function formatDateYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Recupere l'activite ciblee depuis Intervals.icu (activity_id ou latest).
 * Signale `isRecent` (< 6h) pour activer le mode degrade ".fit en attente" si besoin.
 */
export async function fetchDebriefTargetActivity({
  athleteId,
  apiKey,
  activityId = null,
  proxyUrl = "",
  fetchImpl = globalThis.fetch
}) {
  const baseUrl = resolveIntervalsBaseUrl(proxyUrl);
  const headers = {
    Authorization: buildBasicAuthHeader(apiKey),
    Accept: "application/json"
  };

  if (activityId) {
    const url = `${baseUrl}/activity/${encodeURIComponent(String(activityId))}`;
    const res = await fetchImpl(url, { method: "GET", headers });
    if (!res.ok) {
      const diag = classifySyncError(null, res.status);
      const err = new Error(diag.message);
      err.code = diag.code;
      err.status = res.status;
      throw err;
    }
    const activity = await res.json();
    return { activity, isRecent: true, recentActivities: [activity] };
  }

  const aid = encodeURIComponent(String(athleteId || "0").trim() || "0");
  const now = new Date();
  const oldest = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const url = `${baseUrl}/athlete/${aid}/activities?oldest=${formatDateYmd(oldest)}&newest=${formatDateYmd(now)}`;

  const res = await fetchImpl(url, { method: "GET", headers });
  if (!res.ok) {
    const diag = classifySyncError(null, res.status);
    const err = new Error(diag.message);
    err.code = diag.code;
    err.status = res.status;
    throw err;
  }

  const list = await res.json();
  const activities = Array.isArray(list) ? list : [];
  activities.sort((a, b) => {
    const ta = Date.parse(a?.start_date_local || a?.start_date || "") || 0;
    const tb = Date.parse(b?.start_date_local || b?.start_date || "") || 0;
    return tb - ta;
  });

  if (activities.length === 0) {
    return { activity: null, isRecent: false, recentActivities: [] };
  }

  const latest = activities[0];
  const latestTs = Date.parse(latest?.start_date || latest?.start_date_local || "") || 0;
  const elapsedSec = Number(latest?.elapsed_time || latest?.moving_time || 0);
  const endTs = latestTs + elapsedSec * 1000;
  const isRecent = endTs > 0 && (Date.now() - endTs) <= RECENT_ACTIVITY_WINDOW_MS;

  return {
    activity: latest,
    isRecent,
    recentActivities: activities.slice(0, 10)
  };
}

/**
 * Envoie le debrief sur Intervals.icu via PUT /api/v1/activity/{activity_id}.
 * En cas d'erreur 400 avec Custom Fields actives, tente automatiquement un fallback sans Custom Fields.
 */
export async function syncDebriefToIntervals({
  activityId,
  apiKey,
  existingActivity = {},
  debriefData = {},
  includeCustomFields = true,
  proxyUrl = "",
  fetchImpl = globalThis.fetch
}) {
  if (!activityId) {
    throw new Error("Aucun activity_id cible pour la synchronisation Intervals.icu.");
  }

  const baseUrl = resolveIntervalsBaseUrl(proxyUrl);
  const url = `${baseUrl}/activity/${encodeURIComponent(String(activityId))}`;
  const headers = {
    Authorization: buildBasicAuthHeader(apiKey),
    "Content-Type": "application/json",
    Accept: "application/json"
  };

  const primaryPayload = buildIntervalsPutPayload({
    existingActivity,
    debriefData,
    includeCustomFields
  });

  try {
    const res = await fetchImpl(url, {
      method: "PUT",
      headers,
      body: JSON.stringify(primaryPayload)
    });

    if (res.ok) {
      const updated = await res.json().catch(() => null);
      return {
        ok: true,
        usedFallbackWithoutCustomFields: false,
        payload: primaryPayload,
        activity: updated
      };
    }

    if (res.status === 400 && includeCustomFields) {
      const fallbackPayload = buildIntervalsPutPayload({
        existingActivity,
        debriefData,
        includeCustomFields: false
      });
      const fallbackRes = await fetchImpl(url, {
        method: "PUT",
        headers,
        body: JSON.stringify(fallbackPayload)
      });

      if (fallbackRes.ok) {
        const updated = await fallbackRes.json().catch(() => null);
        return {
          ok: true,
          usedFallbackWithoutCustomFields: true,
          payload: fallbackPayload,
          activity: updated
        };
      }

      const diag = classifySyncError(null, fallbackRes.status);
      return {
        ok: false,
        status: fallbackRes.status,
        code: diag.code,
        message: diag.message,
        payload: fallbackPayload
      };
    }

    const diag = classifySyncError(null, res.status);
    return {
      ok: false,
      status: res.status,
      code: diag.code,
      message: diag.message,
      payload: primaryPayload
    };
  } catch (err) {
    const diag = classifySyncError(err, null);
    return {
      ok: false,
      status: null,
      code: diag.code,
      message: diag.message,
      payload: primaryPayload
    };
  }
}

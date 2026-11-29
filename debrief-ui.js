/**
 * Interface Tactile Mobile-First (< 45s) pour le Module Post-Sortie PhysioPulse.
 * - Deep links : ?mode=debrief&target=latest | ?mode=debrief&activity_id=<ID>
 * - Capture audio MediaRecorder (opus/webm/mp4, plafond 3 min) + texte libre (Gboard)
 * - Mode degrade hors-ligne / .fit en attente (IndexedDB queue + synchro differee)
 * - Etape 2 : validation rapide 1-tap, tags controles, questions adaptatives, PUT Intervals.icu
 */

import { loadVault } from "./vault.js";
import { CONTROLLED_TAGS, computeDebriefTier } from "./debrief-tier.js";
import {
  saveCaptureToQueue,
  listQueueItems,
  deleteQueueItem,
  saveArchiveEntry,
  listPendingArchiveEntries,
  downloadArchiveJsonl
} from "./debrief-storage.js";
import { analyzeDebriefWithGemini } from "./debrief-ai.js";
import {
  fetchDebriefTargetActivity,
  syncDebriefToIntervals,
  formatDebriefBlock
} from "./debrief-sync.js";

const PROXY_URL_STORAGE_KEY = "PHYSIOPULSE_INTERVALS_PROXY_URL";
const CUSTOM_FIELDS_OPT_KEY = "PHYSIOPULSE_INCLUDE_CUSTOM_FIELDS";
const MAX_RECORDING_SEC = 180; // Plafond de securite 3 min

const FIXED_FIELD_META = Object.freeze({
  rpe_session: { label: "RPE Seance", min: 1, max: 10, step: 1, unit: "/10", quick: [2, 4, 6, 7, 8, 9, 10] },
  feel: { label: "Ressenti (Feel)", min: 1, max: 5, step: 1, unit: "/5", quick: [1, 2, 3, 4, 5] },
  neuromusc_fat: { label: "Fatigue Neuromusc.", min: 1, max: 5, step: 1, unit: "/5", quick: [1, 2, 3, 4, 5] },
  carb_gh: { label: "Glucides (g/h)", min: 0, max: 150, step: 10, unit: "g/h", quick: [0, 30, 60, 80, 90, 110] },
  gi_comfort: { label: "Confort Digestif", min: 1, max: 5, step: 1, unit: "/5", quick: [1, 2, 3, 4, 5] },
  thermal_sens: { label: "Sensation Thermique", min: -4, max: 4, step: 1, unit: "", quick: [-2, -1, 0, 1, 2, 3, 4] },
  thermal_comf: { label: "Confort Thermique", min: -4, max: 4, step: 1, unit: "", quick: [-3, -2, -1, 0, 1, 2] },
  pain_flag: { label: "Douleur / Asymetrie", min: 0, max: 1, step: 1, unit: "", quick: [0, 1] }
});

const state = {
  open: false,
  step: 1,
  targetMode: "latest",
  targetActivityId: null,
  activity: null,
  recentActivities: [],
  isPendingFitMode: false,
  tierResult: null,
  mediaRecorder: null,
  mediaStream: null,
  audioChunks: [],
  audioBlob: null,
  audioMimeType: null,
  audioDurationSec: 0,
  recordTimerId: null,
  recordStartedAt: 0,
  currentQueueId: null,
  freeText: "",
  aiResult: null,
  fixedValues: {
    rpe_session: null,
    feel: null,
    thermal_sens: null,
    thermal_comf: null,
    gi_comfort: null,
    carb_gh: null,
    neuromusc_fat: null,
    pain_flag: 0
  },
  selectedTags: new Set(),
  adaptiveAnswers: {},
  lastDescriptionBlock: "",
  busy: false
};

const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function getProxyUrl() {
  try {
    return (window.localStorage.getItem(PROXY_URL_STORAGE_KEY) || "").trim();
  } catch {
    return "";
  }
}

function setProxyUrl(url) {
  try {
    window.localStorage.setItem(PROXY_URL_STORAGE_KEY, String(url || "").trim());
  } catch {
    /* Ignore */
  }
}

function getIncludeCustomFields() {
  try {
    const raw = window.localStorage.getItem(CUSTOM_FIELDS_OPT_KEY);
    return raw === null ? true : raw === "1";
  } catch {
    return true;
  }
}

function setIncludeCustomFields(val) {
  try {
    window.localStorage.setItem(CUSTOM_FIELDS_OPT_KEY, val ? "1" : "0");
  } catch {
    /* Ignore */
  }
}

function pickSupportedAudioMime() {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "";
  }
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return "";
}

function formatTimer(sec) {
  const s = Math.max(0, Math.floor(sec));
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function showDebriefAlert(message, tone = "info") {
  const el = $("debrief-alert");
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.textContent = "";
    el.className = "alert-banner";
    return;
  }
  el.hidden = false;
  el.className = `alert-banner alert-${tone}`;
  el.textContent = message;
}

function renderActivitySummary() {
  const box = $("debrief-activity-summary");
  const selectEl = $("debrief-activity-select");
  if (!box) return;

  if (selectEl) {
    if (state.recentActivities.length > 0) {
      selectEl.hidden = false;
      selectEl.innerHTML =
        `<option value="">-- Mode Debrief en attente (sans activite) --</option>` +
        state.recentActivities
          .map((act) => {
            const dateStr = String(act.start_date_local || "").slice(0, 16).replace("T", " ");
            const selected = state.activity && String(act.id) === String(state.activity.id) ? "selected" : "";
            return `<option value="${escapeHtml(act.id)}" ${selected}>${escapeHtml(dateStr)} · ${escapeHtml(act.name || "Seance")}</option>`;
          })
          .join("");
    } else {
      selectEl.hidden = true;
    }
  }

  const tierRes = computeDebriefTier(state.activity || {}, { painFlag: state.fixedValues.pain_flag });
  state.tierResult = tierRes;

  if (!state.activity || state.isPendingFitMode) {
    box.innerHTML = `
      <div class="debrief-meta-row">
        <span class="badge badge-warn">Mode Debrief en attente (.fit / hors-ligne)</span>
        <span class="badge badge-info">${escapeHtml(tierRes.tier_label)}</span>
      </div>
      <p class="debrief-meta-sub">Aucune activite recente (&lt; 6h) detectee ou hors-ligne. Enregistrez votre vocal maintenant : il sera stocke en securite dans IndexedDB.</p>
    `;
    return;
  }

  const m = tierRes.metrics;
  const stats = [
    m.duration_min !== null ? `${Math.round(m.duration_min)} min` : null,
    m.intensity_factor !== null ? `IF ${m.intensity_factor}` : null,
    m.tss !== null ? `TSS ${Math.round(m.tss)}` : null,
    m.pa_hr_decoupling_pct !== null ? `Pa:Hr ${m.pa_hr_decoupling_pct}%` : null,
    m.core_temp_max !== null ? `Tcore ${m.core_temp_max}°C` : null
  ].filter(Boolean);

  box.innerHTML = `
    <div class="debrief-meta-row">
      <strong>${escapeHtml(m.name)}</strong>
      <span class="badge badge-info">${escapeHtml(tierRes.tier_label)}</span>
    </div>
    <p class="debrief-meta-sub">${escapeHtml(stats.join(" · ") || "Metriques partielles")} · Max ${tierRes.max_questions} question(s)</p>
  `;
}

async function refreshPendingBanner() {
  const banner = $("debrief-pending-bar");
  const countEl = $("debrief-pending-count");
  if (!banner || !countEl) return;

  try {
    const [queueItems, pendingArchives] = await Promise.all([
      listQueueItems(),
      listPendingArchiveEntries()
    ]);
    const pendingQueue = queueItems.filter((q) => q.status === "pending_fit" || q.status === "captured");
    const total = pendingQueue.length + pendingArchives.length;
    if (total > 0) {
      banner.hidden = false;
      countEl.textContent = `${total} debrief(s) en attente (${pendingQueue.length} brut, ${pendingArchives.length} a synchroniser)`;
    } else {
      banner.hidden = true;
    }
  } catch {
    banner.hidden = true;
  }
}

async function loadTargetActivity() {
  const vault = loadVault();
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    state.activity = null;
    state.isPendingFitMode = true;
    renderActivitySummary();
    showDebriefAlert("Mode hors-ligne : enregistrez votre debrief en attente, il sera synchronise au retour reseau.", "warn");
    return;
  }

  if (!vault.INTERVALS_API_KEY) {
    state.activity = null;
    state.isPendingFitMode = true;
    renderActivitySummary();
    showDebriefAlert("Cle INTERVALS_API_KEY manquante : mode hors-ligne actif (ouvrez le coffre-fort pour synchroniser).", "warn");
    return;
  }

  showDebriefAlert("Chargement de l'activite Intervals.icu...", "info");
  try {
    const res = await fetchDebriefTargetActivity({
      athleteId: vault.INTERVALS_ATHLETE_ID,
      apiKey: vault.INTERVALS_API_KEY,
      activityId: state.targetActivityId,
      proxyUrl: getProxyUrl()
    });
    state.recentActivities = res.recentActivities || [];
    if (res.activity && (state.targetActivityId || res.isRecent)) {
      state.activity = res.activity;
      state.isPendingFitMode = false;
      showDebriefAlert("", "info");
    } else {
      state.activity = null;
      state.isPendingFitMode = true;
      showDebriefAlert("Aucune activite recente (< 6h) sur Intervals.icu : mode 'Debrief en attente' active (ou choisissez une seance dans la liste).", "warn");
    }
  } catch (err) {
    state.activity = null;
    state.isPendingFitMode = true;
    showDebriefAlert(`Impossible de charger l'activite (${err.message}). Mode 'Debrief en attente' active.`, "warn");
  }
  renderActivitySummary();
}

function stopMediaTracks() {
  if (state.mediaStream) {
    for (const track of state.mediaStream.getTracks()) {
      track.stop();
    }
    state.mediaStream = null;
  }
  if (state.recordTimerId) {
    clearInterval(state.recordTimerId);
    state.recordTimerId = null;
  }
}

async function toggleRecording() {
  const recBtn = $("btn-debrief-rec");
  const timerEl = $("debrief-rec-timer");
  const audioStatusEl = $("debrief-audio-status");

  if (state.mediaRecorder && state.mediaRecorder.state === "recording") {
    state.mediaRecorder.stop();
    return;
  }

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showDebriefAlert("Enregistrement micro non supporte sur ce navigateur. Utilisez le champ texte libre (dictee Gboard).", "warn");
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    state.mediaStream = stream;
    state.audioChunks = [];
    const mime = pickSupportedAudioMime();
    const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    state.mediaRecorder = recorder;
    state.audioMimeType = recorder.mimeType || mime || "audio/webm";
    state.recordStartedAt = Date.now();

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        state.audioChunks.push(ev.data);
      }
    };

    recorder.onstop = async () => {
      stopMediaTracks();
      const durationSec = Math.min(MAX_RECORDING_SEC, Math.round((Date.now() - state.recordStartedAt) / 1000));
      state.audioDurationSec = durationSec;
      state.audioBlob = new Blob(state.audioChunks, { type: state.audioMimeType || "audio/webm" });
      if (recBtn) {
        recBtn.classList.remove("is-recording");
        recBtn.innerHTML = `<span aria-hidden="true">&#127908;</span><span>Re-enregistrer</span>`;
      }
      if (audioStatusEl) {
        audioStatusEl.textContent = `Audio capture (${formatTimer(durationSec)}, ${(state.audioBlob.size / 1024).toFixed(0)} Ko) · Sauvegarde IndexedDB OK`;
      }

      // Sauvegarde immediate dans IndexedDB (queue)
      const freeText = ($("debrief-free-text")?.value || "").trim();
      try {
        const saved = await saveCaptureToQueue({
          id: state.currentQueueId,
          audioBlob: state.audioBlob,
          audioMimeType: state.audioMimeType,
          audioDurationSec: durationSec,
          freeText,
          activityId: state.activity?.id || null,
          activityName: state.activity?.name || null,
          status: state.isPendingFitMode ? "pending_fit" : "captured"
        });
        state.currentQueueId = saved.id;
        await refreshPendingBanner();
      } catch (dbErr) {
        showDebriefAlert(`Avertissement stockage local : ${dbErr.message}`, "warn");
      }
    };

    recorder.start(500);
    if (recBtn) {
      recBtn.classList.add("is-recording");
      recBtn.innerHTML = `<span aria-hidden="true">&#9209;</span><span>Stop micro</span>`;
    }
    if (audioStatusEl) {
      audioStatusEl.textContent = "Enregistrement en cours...";
    }

    state.recordTimerId = setInterval(() => {
      const elapsed = Math.floor((Date.now() - state.recordStartedAt) / 1000);
      if (timerEl) {
        timerEl.textContent = `${formatTimer(elapsed)} / ${formatTimer(MAX_RECORDING_SEC)}`;
      }
      if (elapsed >= MAX_RECORDING_SEC && state.mediaRecorder?.state === "recording") {
        state.mediaRecorder.stop();
        showDebriefAlert("Plafond de 3 minutes atteint : enregistrement arrete et sauvegarde.", "info");
      }
    }, 250);
  } catch (err) {
    stopMediaTracks();
    showDebriefAlert(`Acces micro refuse ou indisponible (${err.message}). Utilisez le champ texte libre.`, "warn");
  }
}

async function handleSavePendingOnly() {
  const freeText = ($("debrief-free-text")?.value || "").trim();
  if (!state.audioBlob && !freeText) {
    showDebriefAlert("Enregistrez un vocal ou saisissez un texte avant de mettre en attente.", "warn");
    return;
  }
  const saved = await saveCaptureToQueue({
    id: state.currentQueueId,
    audioBlob: state.audioBlob,
    audioMimeType: state.audioMimeType,
    audioDurationSec: state.audioDurationSec,
    freeText,
    activityId: state.activity?.id || null,
    activityName: state.activity?.name || null,
    status: "pending_fit"
  });
  state.currentQueueId = saved.id;
  await refreshPendingBanner();
  showDebriefAlert("Debrief sauvegarde localement en attente (.fit / reseau).", "ok");
}

function renderStep2() {
  const step1El = $("debrief-step-1");
  const step2El = $("debrief-step-2");
  if (step1El) step1El.hidden = state.step !== 1;
  if (step2El) step2El.hidden = state.step !== 2;
  if (state.step !== 2) return;

  const transcriptEl = $("debrief-transcript-edit");
  if (transcriptEl && state.aiResult) {
    transcriptEl.value = state.aiResult.transcript_clean || state.freeText || "";
  }

  renderFixedFieldsGrid();
  renderTagsGrid();
  renderAdaptiveQuestions();
}

function renderFixedFieldsGrid() {
  const container = $("debrief-fixed-fields");
  if (!container) return;

  const tierRes = computeDebriefTier(state.activity || {}, { painFlag: state.fixedValues.pain_flag });
  state.tierResult = tierRes;
  const fieldsToShow = tierRes.visible_fields;

  container.innerHTML = fieldsToShow
    .map((key) => {
      const meta = FIXED_FIELD_META[key];
      const val = state.fixedValues[key];
      const isMissing = val === null || val === undefined || val === "";
      const buttonsHtml = meta.quick
        .map((optVal) => {
          const active = !isMissing && Number(val) === Number(optVal) ? "is-selected" : "";
          const label = key === "pain_flag" ? (optVal === 1 ? "Oui (1)" : "Non (0)") : `${optVal}`;
          return `<button type="button" class="debrief-chip ${active}" data-field="${key}" data-val="${optVal}">${label}</button>`;
        })
        .join("");

      return `
        <div class="debrief-field-card ${isMissing ? "is-missing-field" : ""}">
          <div class="debrief-field-head">
            <span class="debrief-field-label">${escapeHtml(meta.label)}</span>
            <span class="debrief-field-val">${isMissing ? "Manquant" : `${val}${meta.unit ? " " + meta.unit : ""}`}</span>
          </div>
          <div class="debrief-chips-row">${buttonsHtml}</div>
        </div>
      `;
    })
    .join("");
}

function renderTagsGrid() {
  const container = $("debrief-tags-grid");
  if (!container) return;
  container.innerHTML = CONTROLLED_TAGS.map((tag) => {
    const active = state.selectedTags.has(tag) ? "is-selected" : "";
    return `<button type="button" class="debrief-chip debrief-tag-chip ${active}" data-tag="${escapeHtml(tag)}">${escapeHtml(tag)}</button>`;
  }).join("");
}

function trySyncQuestionToFixedField(questionObj, answerText) {
  const keyText = `${questionObj.id || ""} ${questionObj.category || ""} ${questionObj.question || ""}`.toLowerCase();
  let targetField = null;
  if (keyText.includes("thermal_comf") || keyText.includes("confort thermique")) targetField = "thermal_comf";
  else if (keyText.includes("thermal_sens") || keyText.includes("chaleur") || keyText.includes("thermique")) targetField = "thermal_sens";
  else if (keyText.includes("gi_comfort") || keyText.includes("digest")) targetField = "gi_comfort";
  else if (keyText.includes("carb") || keyText.includes("glucid")) targetField = "carb_gh";
  else if (keyText.includes("neuromusc") || keyText.includes("muscul")) targetField = "neuromusc_fat";
  else if (keyText.includes("rpe")) targetField = "rpe_session";
  else if (keyText.includes("feel") || keyText.includes("ressenti")) targetField = "feel";
  else if (keyText.includes("pain") || keyText.includes("douleur") || keyText.includes("asymet")) targetField = "pain_flag";

  if (!targetField) return;
  const current = state.fixedValues[targetField];
  if (current !== null && current !== undefined && targetField !== "pain_flag") return;

  const numMatch = String(answerText).match(/-?\d+(\.\d+)?/);
  if (numMatch) {
    const num = Number(numMatch[0]);
    const meta = FIXED_FIELD_META[targetField];
    if (Number.isFinite(num) && num >= meta.min && num <= meta.max) {
      state.fixedValues[targetField] = num;
      renderFixedFieldsGrid();
      return;
    }
  }
  if (targetField === "pain_flag" && /oui|douleur|gene|asymet/i.test(answerText)) {
    state.fixedValues.pain_flag = 1;
    renderFixedFieldsGrid();
  }
}

function renderAdaptiveQuestions() {
  const container = $("debrief-questions-list");
  if (!container) return;
  const questions = state.aiResult?.adaptive_questions || [];
  if (questions.length === 0) {
    container.innerHTML = `<p class="debrief-meta-sub">Aucune question complementaire necessaire pour cette seance.</p>`;
    return;
  }

  container.innerHTML = questions
    .map((q) => {
      const selected = state.adaptiveAnswers[q.id] || "";
      const optsHtml = q.options
        .map((opt) => {
          const isSel = selected === opt ? "is-selected" : "";
          return `<button type="button" class="debrief-chip ${isSel}" data-qid="${escapeHtml(q.id)}" data-opt="${escapeHtml(opt)}">${escapeHtml(opt)}</button>`;
        })
        .join("");
      return `
        <div class="debrief-question-card">
          <div class="debrief-question-title">${escapeHtml(q.question)}</div>
          <div class="debrief-chips-row">${optsHtml}</div>
        </div>
      `;
    })
    .join("");
}

async function handleAnalyze() {
  if (state.busy) return;
  const freeText = ($("debrief-free-text")?.value || "").trim();
  state.freeText = freeText;

  if (!state.audioBlob && !freeText) {
    showDebriefAlert("Enregistrez un vocal ou saisissez un texte libre avant d'analyser.", "warn");
    return;
  }

  const vault = loadVault();
  if (!vault.GEMINI_API_KEY) {
    showDebriefAlert("Cle GEMINI_API_KEY manquante dans le coffre-fort.", "crit");
    return;
  }

  state.busy = true;
  const btn = $("btn-debrief-analyze");
  if (btn) btn.disabled = true;
  showDebriefAlert("Analyse multimodale Gemini (gemini-3.8-flash) en cours...", "info");

  try {
    const tierResult = computeDebriefTier(state.activity || {}, { painFlag: 0 });
    state.tierResult = tierResult;

    const result = await analyzeDebriefWithGemini({
      geminiApiKey: vault.GEMINI_API_KEY,
      tierResult,
      audioBlob: state.audioBlob,
      audioMimeType: state.audioMimeType,
      freeText
    });

    state.aiResult = result;
    state.fixedValues = {
      rpe_session: result.rpe_session,
      feel: result.feel,
      thermal_sens: result.thermal_sens,
      thermal_comf: result.thermal_comf,
      gi_comfort: result.gi_comfort,
      carb_gh: result.carb_gh,
      neuromusc_fat: result.neuromusc_fat,
      pain_flag: result.pain_flag ?? 0
    };
    state.selectedTags = new Set(result.prefilled_tags || []);
    state.adaptiveAnswers = {};
    state.step = 2;
    showDebriefAlert("", "info");
    renderStep2();
  } catch (err) {
    showDebriefAlert(`Erreur analyse Gemini : ${err.message}`, "crit");
  } finally {
    state.busy = false;
    if (btn) btn.disabled = false;
  }
}

function buildCurrentDebriefData() {
  const transcript = ($("debrief-transcript-edit")?.value || state.aiResult?.transcript_clean || state.freeText || "").trim();
  const questions = state.aiResult?.adaptive_questions || [];
  const adaptive_qa = questions
    .filter((q) => Boolean(state.adaptiveAnswers[q.id]))
    .map((q) => ({
      id: q.id,
      category: q.category,
      question: q.question,
      answer: state.adaptiveAnswers[q.id]
    }));

  return {
    version: 1,
    recorded_at: new Date().toISOString(),
    activity_id: state.activity?.id ? String(state.activity.id) : null,
    activity_name: state.activity?.name || null,
    tier: state.tierResult?.tier ?? 1,
    transcript,
    fixed: { ...state.fixedValues },
    tags: [...state.selectedTags],
    adaptive_qa
  };
}

async function handleSaveToIntervals() {
  if (state.busy) return;
  state.busy = true;
  const saveBtn = $("btn-debrief-save");
  const copyBtn = $("btn-debrief-copy-block");
  if (saveBtn) saveBtn.disabled = true;

  const debriefData = buildCurrentDebriefData();
  const blockText = formatDebriefBlock(debriefData);
  state.lastDescriptionBlock = blockText;

  // Toujours sauvegarder dans IndexedDB (archive) avant le PUT
  const archiveEntry = await saveArchiveEntry({
    ...debriefData,
    sync_status: "pending_sync",
    intervals_description: blockText
  });

  if (!debriefData.activity_id) {
    showDebriefAlert("Debrief archive localement en attente d'une activite (.fit). Cliquez sur 'Synchroniser' des qu'elle apparait.", "warn");
    if (copyBtn) copyBtn.hidden = false;
    await refreshPendingBanner();
    state.busy = false;
    if (saveBtn) saveBtn.disabled = false;
    return;
  }

  const vault = loadVault();
  showDebriefAlert("Enregistrement sur Intervals.icu...", "info");

  try {
    const syncRes = await syncDebriefToIntervals({
      activityId: debriefData.activity_id,
      apiKey: vault.INTERVALS_API_KEY,
      existingActivity: state.activity || {},
      debriefData,
      includeCustomFields: getIncludeCustomFields(),
      proxyUrl: getProxyUrl()
    });

    if (syncRes.ok) {
      await saveArchiveEntry({
        ...archiveEntry,
        sync_status: "synced",
        sync_error: null
      });
      if (state.currentQueueId) {
        await deleteQueueItem(state.currentQueueId).catch(() => {});
        state.currentQueueId = null;
      }
      const fallbackNote = syncRes.usedFallbackWithoutCustomFields
        ? " (fallback auto sans Custom Fields apres HTTP 400)"
        : "";
      showDebriefAlert(`Debrief enregistre sur Intervals.icu${fallbackNote} et archive localement.`, "ok");
      if (copyBtn) copyBtn.hidden = true;
    } else {
      await saveArchiveEntry({
        ...archiveEntry,
        sync_status: "pending_sync",
        sync_error: `${syncRes.code}: ${syncRes.message}`
      });
      showDebriefAlert(`[${syncRes.code}] ${syncRes.message}`, "crit");
      if (copyBtn) copyBtn.hidden = false;
    }
  } catch (err) {
    await saveArchiveEntry({
      ...archiveEntry,
      sync_status: "pending_sync",
      sync_error: err.message
    });
    showDebriefAlert(`Echec synchro (${err.message}). Archive locale conservee.`, "crit");
    if (copyBtn) copyBtn.hidden = false;
  } finally {
    await refreshPendingBanner();
    state.busy = false;
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function handleSyncPending() {
  const vault = loadVault();
  if (!vault.INTERVALS_API_KEY) {
    showDebriefAlert("Cle INTERVALS_API_KEY requise pour synchroniser les debriefs en attente.", "warn");
    return;
  }

  showDebriefAlert("Synchronisation des debriefs en attente...", "info");
  let syncedCount = 0;
  let failedCount = 0;

  // 1. Recharger la derniere activite pour rattacher les entrees sans activity_id
  let latestActivity = state.activity;
  try {
    const fetched = await fetchDebriefTargetActivity({
      athleteId: vault.INTERVALS_ATHLETE_ID,
      apiKey: vault.INTERVALS_API_KEY,
      proxyUrl: getProxyUrl()
    });
    if (fetched.activity) {
      latestActivity = fetched.activity;
      state.activity = fetched.activity;
      state.recentActivities = fetched.recentActivities || [];
      state.isPendingFitMode = false;
      renderActivitySummary();
    }
  } catch {
    /* On continue quand meme pour les entrees ayant deja un activity_id */
  }

  const pendingArchives = await listPendingArchiveEntries();
  for (const entry of pendingArchives) {
    const targetId = entry.activity_id || latestActivity?.id;
    if (!targetId) {
      failedCount++;
      continue;
    }
    const res = await syncDebriefToIntervals({
      activityId: targetId,
      apiKey: vault.INTERVALS_API_KEY,
      existingActivity: String(targetId) === String(latestActivity?.id) ? latestActivity : {},
      debriefData: entry,
      includeCustomFields: getIncludeCustomFields(),
      proxyUrl: getProxyUrl()
    });
    if (res.ok) {
      await saveArchiveEntry({ ...entry, activity_id: String(targetId), sync_status: "synced", sync_error: null });
      syncedCount++;
    } else {
      await saveArchiveEntry({ ...entry, sync_error: `${res.code}: ${res.message}` });
      failedCount++;
    }
  }

  // 2. Si une capture brute est en queue, la charger dans l'etape 1 pour analyse
  const queueItems = await listQueueItems();
  if (queueItems.length > 0 && !state.audioBlob && !($("debrief-free-text")?.value || "").trim()) {
    const first = queueItems[0];
    state.currentQueueId = first.id;
    state.audioBlob = first.audio_blob || null;
    state.audioMimeType = first.audio_mime_type || null;
    state.audioDurationSec = first.audio_duration_sec || 0;
    if ($("debrief-free-text")) $("debrief-free-text").value = first.free_text || "";
    if ($("debrief-audio-status") && state.audioBlob) {
      $("debrief-audio-status").textContent = `Audio en attente charge (${formatTimer(state.audioDurationSec)})`;
    }
  }

  await refreshPendingBanner();
  showDebriefAlert(
    `Synchro terminee : ${syncedCount} envoye(s), ${failedCount} en attente.`,
    failedCount === 0 ? "ok" : "warn"
  );
}

export function openDebriefView(options = {}) {
  const section = $("debrief-section");
  if (!section) return;
  state.open = true;
  state.step = 1;
  state.targetMode = options.target || "latest";
  state.targetActivityId = options.activityId || null;

  section.hidden = false;
  renderStep2();
  refreshPendingBanner();
  loadTargetActivity();
  section.scrollIntoView({ behavior: "smooth", block: "start" });
}

export function closeDebriefView() {
  const section = $("debrief-section");
  if (!section) return;
  stopMediaTracks();
  state.open = false;
  section.hidden = true;
}

export function initDebriefModule() {
  const openBtn = $("btn-open-debrief");
  const closeBtn = $("btn-debrief-close");
  const recBtn = $("btn-debrief-rec");
  const analyzeBtn = $("btn-debrief-analyze");
  const savePendingBtn = $("btn-debrief-save-pending");
  const backBtn = $("btn-debrief-back");
  const saveIntervalsBtn = $("btn-debrief-save");
  const copyBlockBtn = $("btn-debrief-copy-block");
  const syncPendingBtn = $("btn-debrief-sync-pending");
  const exportJsonlBtn = $("btn-debrief-export-jsonl");
  const activitySelect = $("debrief-activity-select");
  const customFieldsCheck = $("debrief-include-custom-fields");
  const proxyInput = $("debrief-proxy-url");

  if (customFieldsCheck) {
    customFieldsCheck.checked = getIncludeCustomFields();
    customFieldsCheck.addEventListener("change", () => setIncludeCustomFields(customFieldsCheck.checked));
  }

  if (proxyInput) {
    proxyInput.value = getProxyUrl();
    proxyInput.addEventListener("change", () => setProxyUrl(proxyInput.value));
  }

  openBtn?.addEventListener("click", () => {
    if (state.open) closeDebriefView();
    else openDebriefView({ target: "latest" });
  });

  closeBtn?.addEventListener("click", closeDebriefView);
  recBtn?.addEventListener("click", toggleRecording);
  analyzeBtn?.addEventListener("click", handleAnalyze);
  savePendingBtn?.addEventListener("click", handleSavePendingOnly);
  backBtn?.addEventListener("click", () => {
    state.step = 1;
    renderStep2();
  });
  saveIntervalsBtn?.addEventListener("click", handleSaveToIntervals);
  syncPendingBtn?.addEventListener("click", handleSyncPending);

  exportJsonlBtn?.addEventListener("click", async () => {
    try {
      const count = await downloadArchiveJsonl();
      showDebriefAlert(`Export JSONL termine (${count} entree(s)).`, "ok");
    } catch (err) {
      showDebriefAlert(`Echec export JSONL : ${err.message}`, "crit");
    }
  });

  copyBlockBtn?.addEventListener("click", async () => {
    if (!state.lastDescriptionBlock) return;
    try {
      await navigator.clipboard.writeText(state.lastDescriptionBlock);
      showDebriefAlert("Bloc description copie dans le presse-papiers.", "ok");
    } catch {
      showDebriefAlert("Copie auto impossible : selectionnez le texte manuellement.", "warn");
    }
  });

  activitySelect?.addEventListener("change", () => {
    const val = activitySelect.value;
    if (!val) {
      state.activity = null;
      state.isPendingFitMode = true;
    } else {
      state.activity = state.recentActivities.find((a) => String(a.id) === val) || null;
      state.isPendingFitMode = !state.activity;
    }
    renderActivitySummary();
  });

  // Delegation 1-tap pour champs fixes, tags et questions adaptatives
  $("debrief-fixed-fields")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-field]");
    if (!btn) return;
    const field = btn.dataset.field;
    const val = Number(btn.dataset.val);
    state.fixedValues[field] = Number.isFinite(val) ? val : null;
    renderFixedFieldsGrid();
  });

  $("debrief-tags-grid")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-tag]");
    if (!btn) return;
    const tag = btn.dataset.tag;
    if (state.selectedTags.has(tag)) state.selectedTags.delete(tag);
    else state.selectedTags.add(tag);
    renderTagsGrid();
  });

  $("debrief-questions-list")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-qid]");
    if (!btn) return;
    const qid = btn.dataset.qid;
    const opt = btn.dataset.opt;
    state.adaptiveAnswers[qid] = opt;
    const qObj = (state.aiResult?.adaptive_questions || []).find((q) => q.id === qid);
    if (qObj) trySyncQuestionToFixedField(qObj, opt);
    renderAdaptiveQuestions();
  });

  // Deep link routing : ?mode=debrief&target=latest | ?mode=debrief&activity_id=<ID>
  const params = new URLSearchParams(window.location.search);
  if (params.get("mode") === "debrief") {
    openDebriefView({
      target: params.get("target") || "latest",
      activityId: params.get("activity_id") || null
    });
  } else {
    refreshPendingBanner();
  }
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initDebriefModule, { once: true });
  } else {
    initDebriefModule();
  }
}

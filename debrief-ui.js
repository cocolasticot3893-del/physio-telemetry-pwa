/**
 * Interface Hybride Fast-Track RAS (5 s, 0 IA) + Exception-Only Auto-Commit (15-30 s).
 * - Deep links : ?mode=debrief&target=latest | ?mode=debrief&activity_id=<ID>
 * - Voie A : RPE 1-10 + Feel 1-5 + bouton RAS -> PUT immediat sans IA
 * - Voie B : Vocal 1-tap -> Gemini 3.8 Flash -> Auto-Commit immediat + 0 a 2 questions 1-tap
 * - Edition manuelle complete masquee dans le tiroir [Corriger]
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
const MAX_RECORDING_SEC = 180;

const FIXED_FIELD_META = Object.freeze({
  icu_rpe: { label: "RPE Seance", min: 1, max: 10, unit: "/10", quick: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
  feel: { label: "Ressenti (Feel)", min: 1, max: 5, unit: "/5", quick: [1, 2, 3, 4, 5] },
  neuromusc_fat: { label: "Fatigue NM", min: 1, max: 5, unit: "/5", quick: [1, 2, 3, 4, 5] },
  carb_gh: { label: "Glucides (g/h)", min: 0, max: 150, unit: "g/h", quick: [0, 40, 60, 80, 90, 110] },
  gi_comfort: { label: "Confort Digestif", min: 1, max: 5, unit: "/5", quick: [1, 2, 3, 4, 5] },
  thermal_sens: { label: "Sensation Therm.", min: -4, max: 4, unit: "", quick: [-2, -1, 0, 1, 2, 3, 4] },
  thermal_comf: { label: "Confort Therm.", min: -4, max: 4, unit: "", quick: [-3, -2, -1, 0, 1, 2] },
  pain_flag: { label: "Douleur / Asym.", min: 0, max: 1, unit: "", quick: [0, 1] }
});

function createEmptyFixedValues() {
  return {
    icu_rpe: null,
    feel: null,
    thermal_sens: null,
    thermal_comf: null,
    gi_comfort: null,
    carb_gh: null,
    neuromusc_fat: null,
    pain_flag: null
  };
}

const state = {
  open: false,
  view: "capture", // "capture" | "result"
  mode: "fast_ras", // "fast_ras" | "vocal_auto" | "vocal_exception"
  editOpen: false,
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
  currentArchiveId: null,
  recordedAt: null,
  freeText: "",
  aiResult: null,
  fixedValues: createEmptyFixedValues(),
  selectedTags: new Set(),
  adaptiveAnswers: {},
  lastSyncOk: false,
  lastSyncNote: "",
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

function resetCaptureDraft() {
  stopMediaTracks();
  state.view = "capture";
  state.editOpen = false;
  state.mode = "fast_ras";
  state.audioChunks = [];
  state.audioBlob = null;
  state.audioMimeType = null;
  state.audioDurationSec = 0;
  state.currentQueueId = null;
  state.currentArchiveId = null;
  state.recordedAt = null;
  state.freeText = "";
  state.aiResult = null;
  state.fixedValues = createEmptyFixedValues();
  state.selectedTags = new Set();
  state.adaptiveAnswers = {};
  state.lastSyncOk = false;
  state.lastSyncNote = "";
  state.lastDescriptionBlock = "";

  const recBtn = $("btn-debrief-rec");
  if (recBtn) {
    recBtn.classList.remove("is-recording");
    recBtn.innerHTML = `<span aria-hidden="true">&#127908;</span><span>Enregistrer le vocal</span>`;
  }
  if ($("debrief-rec-timer")) $("debrief-rec-timer").textContent = "00:00 / 03:00";
  if ($("debrief-audio-status")) $("debrief-audio-status").textContent = "Pret (15-30 s suffisent)";
  if ($("debrief-free-text")) $("debrief-free-text").value = "";
  showDebriefAlert("", "info");
  renderCurrentView();
}

function renderActivitySummary() {
  const box = $("debrief-activity-summary");
  const selectEl = $("debrief-activity-select");
  if (!box) return;

  if (selectEl) {
    if (state.recentActivities.length > 0) {
      selectEl.hidden = false;
      selectEl.innerHTML =
        `<option value="">-- Mode en attente (.fit / sans activite) --</option>` +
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

  const tierRes = computeDebriefTier(state.activity || {}, { painFlag: state.fixedValues.pain_flag === 1 ? 1 : 0 });
  state.tierResult = tierRes;

  if (!state.activity || state.isPendingFitMode) {
    box.innerHTML = `
      <div class="debrief-meta-row">
        <span class="badge badge-warn">En attente (.fit / hors-ligne)</span>
        <span class="badge badge-info">Stockage IndexedDB actif</span>
      </div>
      <p class="debrief-meta-sub">Aucune activite recente (&lt; 6h) detectee : enregistrez votre RAS ou vocal, synchro auto ensuite.</p>
    `;
    return;
  }

  const m = tierRes.metrics;
  const stats = [
    m.duration_min !== null ? `${Math.round(m.duration_min)} min` : null,
    m.intensity_factor !== null ? `IF ${m.intensity_factor}` : null,
    m.tss !== null ? `TSS ${Math.round(m.tss)}` : null,
    m.pa_hr_decoupling_pct !== null ? `Pa:Hr ${m.pa_hr_decoupling_pct}%` : null,
    m.core_temp_max !== null ? `CORE ${m.core_temp_max} C` : null
  ].filter(Boolean);

  const anomalyBadge =
    tierRes.anomalies.length > 0
      ? `<span class="badge badge-warn">${tierRes.anomalies.length} anomalie(s) · max ${tierRes.max_questions} Q</span>`
      : `<span class="badge badge-info">RAS metrique · 0 Q</span>`;

  box.innerHTML = `
    <div class="debrief-meta-row">
      <strong>${escapeHtml(m.name)}</strong>
      ${anomalyBadge}
    </div>
    <p class="debrief-meta-sub">${escapeHtml(stats.join(" · ") || "Metriques partielles")}</p>
  `;
}

function renderFastTrackRows() {
  const rpeBox = $("debrief-fast-rpe");
  const feelBox = $("debrief-fast-feel");
  if (rpeBox) {
    rpeBox.innerHTML = FIXED_FIELD_META.icu_rpe.quick
      .map((val) => {
        const sel = state.fixedValues.icu_rpe !== null && Number(state.fixedValues.icu_rpe) === val ? "is-selected" : "";
        return `<button type="button" class="debrief-chip debrief-fast-chip ${sel}" data-fast-field="icu_rpe" data-val="${val}">${val}</button>`;
      })
      .join("");
  }
  if (feelBox) {
    const feelLabels = { 1: "1", 2: "2", 3: "3", 4: "4", 5: "5" };
    feelBox.innerHTML = FIXED_FIELD_META.feel.quick
      .map((val) => {
        const sel = state.fixedValues.feel !== null && Number(state.fixedValues.feel) === val ? "is-selected" : "";
        return `<button type="button" class="debrief-chip debrief-fast-chip ${sel}" data-fast-field="feel" data-val="${val}">${feelLabels[val]}</button>`;
      })
      .join("");
  }
}

function buildCompactSummaryLine() {
  const f = state.fixedValues;
  const parts = [];
  if (f.icu_rpe !== null && f.icu_rpe !== undefined) parts.push(`RPE ${f.icu_rpe}`);
  if (f.feel !== null && f.feel !== undefined) parts.push(`Feel ${f.feel}/5`);
  if (f.carb_gh !== null && f.carb_gh !== undefined) parts.push(`${f.carb_gh} g/h`);
  if (f.gi_comfort !== null && f.gi_comfort !== undefined) parts.push(`GI ${f.gi_comfort}/5`);
  if (f.neuromusc_fat !== null && f.neuromusc_fat !== undefined) parts.push(`NM ${f.neuromusc_fat}/5`);
  if (f.thermal_sens !== null && f.thermal_sens !== undefined) parts.push(`Therm ${f.thermal_sens}`);
  if (f.pain_flag === 1) parts.push("Douleur");
  const tags = [...state.selectedTags];
  if (tags.length > 0) parts.push(tags.join(" "));
  return parts.join(" · ") || "Donnees enregistrees";
}

function renderResultView() {
  const banner = $("debrief-commit-banner");
  const statusTitle = $("debrief-commit-title");
  const summaryLine = $("debrief-commit-summary");
  const exceptionsBox = $("debrief-exceptions-box");
  const editDrawer = $("debrief-edit-drawer");
  const toggleEditBtn = $("btn-debrief-toggle-edit");

  if (banner) {
    banner.classList.toggle("is-ok", state.lastSyncOk);
    banner.classList.toggle("is-warn", !state.lastSyncOk);
  }
  if (statusTitle) {
    statusTitle.textContent = state.lastSyncNote || (state.lastSyncOk ? "Enregistre sur Intervals.icu" : "Archive localement");
  }
  if (summaryLine) {
    summaryLine.textContent = buildCompactSummaryLine();
  }
  if (toggleEditBtn) {
    toggleEditBtn.textContent = state.editOpen ? "Masquer" : "Corriger";
  }

  const questions = state.aiResult?.adaptive_questions || [];
  if (exceptionsBox) {
    if (questions.length === 0) {
      exceptionsBox.hidden = true;
      exceptionsBox.innerHTML = "";
    } else {
      exceptionsBox.hidden = false;
      exceptionsBox.innerHTML = questions
        .map((q, idx) => {
          const selected = state.adaptiveAnswers[q.id] || "";
          const optsHtml = q.options
            .map((opt) => {
              const isSel = selected === opt ? "is-selected" : "";
              return `<button type="button" class="debrief-chip ${isSel}" data-qid="${escapeHtml(q.id)}" data-opt="${escapeHtml(opt)}">${escapeHtml(opt)}</button>`;
            })
            .join("");
          const doneTag = selected ? `<span class="debrief-q-saved">&#10003; Enregistre</span>` : "";
          return `
            <div class="debrief-question-card">
              <div class="debrief-question-head">
                <span class="debrief-question-title">${idx + 1}/ ${escapeHtml(q.question)}</span>
                ${doneTag}
              </div>
              <div class="debrief-chips-row">${optsHtml}</div>
            </div>
          `;
        })
        .join("");
    }
  }

  if (editDrawer) {
    editDrawer.hidden = !state.editOpen;
    if (state.editOpen) {
      const transcriptEl = $("debrief-transcript-edit");
      if (transcriptEl) {
        transcriptEl.value = state.aiResult?.summary_short || state.aiResult?.transcript_clean || state.freeText || "";
      }
      renderFixedFieldsGrid();
      renderTagsGrid();
    }
  }
}

function renderCurrentView() {
  const captureEl = $("debrief-capture-view");
  const resultEl = $("debrief-result-view");
  if (captureEl) captureEl.hidden = state.view !== "capture";
  if (resultEl) resultEl.hidden = state.view !== "result";

  renderActivitySummary();
  if (state.view === "capture") {
    renderFastTrackRows();
  } else {
    renderResultView();
  }
}

function renderFixedFieldsGrid() {
  const container = $("debrief-fixed-fields");
  if (!container) return;

  const allKeys = Object.keys(FIXED_FIELD_META);
  container.innerHTML = allKeys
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
        <div class="debrief-field-card">
          <div class="debrief-field-head">
            <span class="debrief-field-label">${escapeHtml(meta.label)}</span>
            <span class="debrief-field-val">${isMissing ? "null" : `${val}${meta.unit ? " " + meta.unit : ""}`}</span>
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
    renderCurrentView();
    showDebriefAlert("Mode hors-ligne : vos saisies seront archivees localement et synchronisees au retour reseau.", "warn");
    return;
  }

  if (!vault.INTERVALS_API_KEY) {
    state.activity = null;
    state.isPendingFitMode = true;
    renderCurrentView();
    showDebriefAlert("Cle INTERVALS_API_KEY manquante : mode hors-ligne actif.", "warn");
    return;
  }

  showDebriefAlert("Chargement de la derniere seance Intervals.icu...", "info");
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
      showDebriefAlert("Aucune activite recente (< 6h) : choisissez une seance ou enregistrez en attente.", "warn");
    }
  } catch (err) {
    state.activity = null;
    state.isPendingFitMode = true;
    showDebriefAlert(`Chargement activite impossible (${err.message}). Mode en attente actif.`, "warn");
  }
  renderCurrentView();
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
    showDebriefAlert("Micro non supporte sur ce navigateur. Utilisez la dictee Gboard dans le champ texte.", "warn");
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
        audioStatusEl.textContent = `Audio pret (${formatTimer(durationSec)}, ${(state.audioBlob.size / 1024).toFixed(0)} Ko)`;
      }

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
        showDebriefAlert(`Avertissement IndexedDB : ${dbErr.message}`, "warn");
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
        showDebriefAlert("Plafond de 3 minutes atteint : audio sauvegarde.", "info");
      }
    }, 250);
  } catch (err) {
    stopMediaTracks();
    showDebriefAlert(`Micro refuse ou indisponible (${err.message}). Utilisez le champ texte.`, "warn");
  }
}

function buildCurrentDebriefData() {
  const editedText = state.editOpen ? ($("debrief-transcript-edit")?.value || "").trim() : "";
  const summaryShort = editedText || state.aiResult?.summary_short || state.freeText || "";
  const transcript = editedText || state.aiResult?.transcript_clean || state.freeText || "";
  const questions = state.aiResult?.adaptive_questions || [];
  const adaptive_qa = questions
    .filter((q) => Boolean(state.adaptiveAnswers[q.id]))
    .map((q) => ({
      id: q.id,
      category: q.category,
      question: q.question,
      answer: state.adaptiveAnswers[q.id]
    }));

  if (!state.recordedAt) {
    state.recordedAt = new Date().toISOString();
  }

  return {
    id: state.currentArchiveId,
    version: 1,
    mode: state.mode,
    recorded_at: state.recordedAt,
    activity_id: state.activity?.id ? String(state.activity.id) : null,
    activity_name: state.activity?.name || null,
    tier: state.tierResult?.tier ?? 1,
    summary_short: summaryShort,
    transcript,
    fixed: { ...state.fixedValues },
    tags: [...state.selectedTags],
    adaptive_qa
  };
}

/**
 * Sauvegarde dans IndexedDB (idempotent via currentArchiveId) et PUT sur Intervals.icu.
 */
async function commitCurrentDebrief({ isUpdate = false } = {}) {
  const copyBtn = $("btn-debrief-copy-block");
  const debriefData = buildCurrentDebriefData();
  const blockText = formatDebriefBlock(debriefData);
  state.lastDescriptionBlock = blockText;

  const savedEntry = await saveArchiveEntry({
    ...debriefData,
    sync_status: "pending_sync",
    intervals_description: blockText
  });
  state.currentArchiveId = savedEntry.id;

  if (!debriefData.activity_id) {
    state.lastSyncOk = false;
    state.lastSyncNote = "Archive localement (en attente .fit)";
    if (copyBtn) copyBtn.hidden = false;
    await refreshPendingBanner();
    renderCurrentView();
    return false;
  }

  const vault = loadVault();
  if (!vault.INTERVALS_API_KEY) {
    state.lastSyncOk = false;
    state.lastSyncNote = "Archive localement (cle Intervals manquante)";
    if (copyBtn) copyBtn.hidden = false;
    await refreshPendingBanner();
    renderCurrentView();
    return false;
  }

  const includeCustom = state.mode === "fast_ras" ? false : getIncludeCustomFields();
  const syncRes = await syncDebriefToIntervals({
    activityId: debriefData.activity_id,
    apiKey: vault.INTERVALS_API_KEY,
    existingActivity: state.activity || {},
    debriefData,
    includeCustomFields: includeCustom,
    proxyUrl: getProxyUrl()
  });

  if (syncRes.ok) {
    if (state.activity) {
      state.activity.description = syncRes.payload.description;
      if (Array.isArray(syncRes.payload.tags)) {
        state.activity.tags = syncRes.payload.tags;
      }
    }
    await saveArchiveEntry({
      ...savedEntry,
      sync_status: "synced",
      sync_error: null
    });
    if (state.currentQueueId) {
      await deleteQueueItem(state.currentQueueId).catch(() => {});
      state.currentQueueId = null;
    }
    state.lastSyncOk = true;
    const fb = syncRes.usedFallbackWithoutCustomFields ? " (sans Custom Fields)" : "";
    state.lastSyncNote = isUpdate
      ? `Mis a jour sur Intervals.icu${fb}`
      : `Enregistre sur Intervals.icu${fb}`;
    if (copyBtn) copyBtn.hidden = true;
    showDebriefAlert("", "info");
  } else {
    await saveArchiveEntry({
      ...savedEntry,
      sync_status: "pending_sync",
      sync_error: `${syncRes.code}: ${syncRes.message}`
    });
    state.lastSyncOk = false;
    state.lastSyncNote = `Archive localement ([${syncRes.code}] synchro differee)`;
    showDebriefAlert(`[${syncRes.code}] ${syncRes.message}`, "crit");
    if (copyBtn) copyBtn.hidden = false;
  }

  await refreshPendingBanner();
  renderCurrentView();
  return syncRes.ok;
}

async function handleFastRasSave() {
  if (state.busy) return;
  if (state.fixedValues.icu_rpe === null && state.fixedValues.feel === null) {
    showDebriefAlert("Selectionnez au moins RPE ou Feel en 1 tap avant d'enregistrer.", "warn");
    return;
  }

  state.busy = true;
  const btn = $("btn-debrief-fast-ras");
  if (btn) btn.disabled = true;

  try {
    state.mode = "fast_ras";
    state.aiResult = null;
    state.adaptiveAnswers = {};
    state.selectedTags = new Set();
    state.view = "result";
    state.editOpen = false;
    showDebriefAlert("Enregistrement rapide sur Intervals.icu...", "info");
    await commitCurrentDebrief({ isUpdate: false });
  } catch (err) {
    showDebriefAlert(`Erreur enregistrement : ${err.message}`, "crit");
  } finally {
    state.busy = false;
    if (btn) btn.disabled = false;
  }
}

async function handleVocalAutoCommit() {
  if (state.busy) return;

  if (state.mediaRecorder && state.mediaRecorder.state === "recording") {
    showDebriefAlert("Arretez d'abord l'enregistrement micro avant d'envoyer.", "warn");
    return;
  }

  const freeText = ($("debrief-free-text")?.value || "").trim();
  state.freeText = freeText;

  if (!state.audioBlob && !freeText) {
    showDebriefAlert("Enregistrez un vocal ou saisissez un texte libre (ou utilisez RAS ci-dessus).", "warn");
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
  showDebriefAlert("Analyse Gemini 3.8 Flash + enregistrement auto...", "info");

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
      icu_rpe: result.icu_rpe ?? state.fixedValues.icu_rpe,
      feel: result.feel ?? state.fixedValues.feel,
      thermal_sens: result.thermal_sens,
      thermal_comf: result.thermal_comf,
      gi_comfort: result.gi_comfort,
      carb_gh: result.carb_gh,
      neuromusc_fat: result.neuromusc_fat,
      pain_flag: result.pain_flag === 1 ? 1 : null
    };
    state.selectedTags = new Set(result.prefilled_tags || []);
    state.adaptiveAnswers = {};
    state.mode = result.adaptive_questions.length > 0 ? "vocal_exception" : "vocal_auto";
    state.view = "result";
    state.editOpen = false;

    await commitCurrentDebrief({ isUpdate: false });
  } catch (err) {
    showDebriefAlert(`Erreur analyse Gemini : ${err.message}`, "crit");
  } finally {
    state.busy = false;
    if (btn) btn.disabled = false;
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
  showDebriefAlert("Vocal sauvegarde localement en attente (.fit / reseau).", "ok");
}

function trySyncQuestionToFixedField(questionObj, answerText) {
  const keyText = `${questionObj.id || ""} ${questionObj.category || ""} ${questionObj.question || ""}`.toLowerCase();
  let targetField = null;
  if (keyText.includes("thermal_comf") || keyText.includes("confort thermique")) targetField = "thermal_comf";
  else if (keyText.includes("thermal_sens") || keyText.includes("chaleur") || keyText.includes("thermique")) targetField = "thermal_sens";
  else if (keyText.includes("gi_comfort") || keyText.includes("digest")) targetField = "gi_comfort";
  else if (keyText.includes("carb") || keyText.includes("glucid")) targetField = "carb_gh";
  else if (keyText.includes("neuromusc") || keyText.includes("muscul")) targetField = "neuromusc_fat";
  else if (keyText.includes("rpe")) targetField = "icu_rpe";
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
      return;
    }
  }
  if (targetField === "pain_flag" && /oui|douleur|gene|asymet|perte|respi/i.test(answerText)) {
    state.fixedValues.pain_flag = 1;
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
      renderCurrentView();
    }
  } catch {
    /* On poursuit avec les entrees ayant deja un activity_id */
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
      includeCustomFields: entry.mode === "fast_ras" ? false : getIncludeCustomFields(),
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
  state.targetMode = options.target || "latest";
  state.targetActivityId = options.activityId || null;

  section.hidden = false;
  resetCaptureDraft();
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

  $("btn-open-debrief")?.addEventListener("click", () => {
    if (state.open) closeDebriefView();
    else openDebriefView({ target: "latest" });
  });

  $("btn-debrief-close")?.addEventListener("click", closeDebriefView);
  $("btn-debrief-rec")?.addEventListener("click", toggleRecording);
  $("btn-debrief-fast-ras")?.addEventListener("click", handleFastRasSave);
  $("btn-debrief-analyze")?.addEventListener("click", handleVocalAutoCommit);
  $("btn-debrief-save-pending")?.addEventListener("click", handleSavePendingOnly);
  $("btn-debrief-sync-pending")?.addEventListener("click", handleSyncPending);

  $("btn-debrief-toggle-edit")?.addEventListener("click", () => {
    state.editOpen = !state.editOpen;
    renderResultView();
  });

  $("btn-debrief-new")?.addEventListener("click", resetCaptureDraft);

  $("btn-debrief-save-corrections")?.addEventListener("click", async () => {
    if (state.busy) return;
    state.busy = true;
    const btn = $("btn-debrief-save-corrections");
    if (btn) btn.disabled = true;
    try {
      await commitCurrentDebrief({ isUpdate: true });
      state.editOpen = false;
      renderResultView();
    } finally {
      state.busy = false;
      if (btn) btn.disabled = false;
    }
  });

  $("btn-debrief-export-jsonl")?.addEventListener("click", async () => {
    try {
      const count = await downloadArchiveJsonl();
      showDebriefAlert(`Export JSONL termine (${count} entree(s)).`, "ok");
    } catch (err) {
      showDebriefAlert(`Echec export JSONL : ${err.message}`, "crit");
    }
  });

  $("btn-debrief-copy-block")?.addEventListener("click", async () => {
    if (!state.lastDescriptionBlock) return;
    try {
      await navigator.clipboard.writeText(state.lastDescriptionBlock);
      showDebriefAlert("Bloc description copie dans le presse-papiers.", "ok");
    } catch {
      showDebriefAlert("Copie auto impossible.", "warn");
    }
  });

  $("debrief-activity-select")?.addEventListener("change", (ev) => {
    const val = ev.target.value;
    if (!val) {
      state.activity = null;
      state.isPendingFitMode = true;
    } else {
      state.activity = state.recentActivities.find((a) => String(a.id) === val) || null;
      state.isPendingFitMode = !state.activity;
    }
    renderCurrentView();
  });

  // Fast-Track RPE / Feel 1-tap
  $("debrief-fast-panel")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-fast-field]");
    if (!btn) return;
    const field = btn.dataset.fastField;
    const val = Number(btn.dataset.val);
    state.fixedValues[field] =
      state.fixedValues[field] !== null && Number(state.fixedValues[field]) === val ? null : val;
    renderFastTrackRows();
  });

  // Exception questions 1-tap -> mise a jour silencieuse immediate
  $("debrief-exceptions-box")?.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-qid]");
    if (!btn || state.busy) return;
    const qid = btn.dataset.qid;
    const opt = btn.dataset.opt;
    state.adaptiveAnswers[qid] = opt;
    const qObj = (state.aiResult?.adaptive_questions || []).find((q) => q.id === qid);
    if (qObj) trySyncQuestionToFixedField(qObj, opt);
    renderResultView();

    state.busy = true;
    try {
      await commitCurrentDebrief({ isUpdate: true });
    } finally {
      state.busy = false;
    }
  });

  // Tiroir [Corriger] : champs fixes (re-cliquer pour remettre a null) & tags
  $("debrief-fixed-fields")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-field]");
    if (!btn) return;
    const field = btn.dataset.field;
    const val = Number(btn.dataset.val);
    state.fixedValues[field] =
      state.fixedValues[field] !== null && Number(state.fixedValues[field]) === val ? null : val;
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
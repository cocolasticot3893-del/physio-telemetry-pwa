/**
 * Pack complet de la journee : un seul fichier Markdown pour Claude, Gemini ou un autre assistant.
 * Reunit Intervals.icu (seances, flux, wellness), les calculs 1 Hz de PhysioPulse, les debriefs locaux
 * et les donnees GlycoLab (glycemie, prises, repas, reponses, note).
 * GlycoLab appelle ce meme module : les deux applis partagent la meme origine, donc le meme stockage local.
 * Aucune cle API, aucun identifiant de compte, aucune position GPS dans le fichier.
 */

import { loadVault } from "./vault.js";
import { resolveIntervalsBaseUrl } from "./debrief-sync.js";
import {
  fetchDayExportBundle,
  fetchIntervalsJson,
  buildGeminiDayMarkdown,
  extractWellnessSummary,
  triggerFileDownload
} from "./export-day-gemini.js";
import { analyzeActivity, buildDailySummary } from "./physio_engine.js";
import { buildInitialContextPayload } from "./gemini_client.js";
import { listArchiveEntries, listQueueItems } from "./debrief-storage.js";

const GLYCOLAB_SCRIPTS = ["engine-cgm.js", "engine-ride.js", "engine-fuel.js", "day-export.js"];
const REFERENCE_DAYS = 7;

/* ------------------------------ Outils ------------------------------ */

const isScalar = (v) => ["string", "number", "boolean"].includes(typeof v) && v !== "" && !(typeof v === "number" && !Number.isFinite(v));
const round = (v, d = 0) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? "" : String(Number(Number(v).toFixed(d))));
const cell = (v) => String(v ?? "").replaceAll("|", "/").replace(/\s*\n\s*/g, " ").trim() || "—";

export function shiftDate(ymd, days) {
  const d = new Date(`${ymd}T12:00:00`);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Identifiants, fichiers, materiel, position : sans valeur pour l'analyse, ou prives
const PRIVATE_KEY = /(^|_)(id|ids|uuid|guid|key|token|hash|url|urls|email|serial|filename|file|oauth|client|latlng|lat|lng|lon|polyline|map|location|city|country|state|place)(_|$)|athlete|external|skyline|_color|^icu_sync|^analyzed|^created|^updated|^deleted|^source$|timezone/i;
const SHOWN = new Set(["name", "description", "type", "start_date", "start_date_local"]);

/** Tous les champs simples d'un objet Intervals.icu, sans identifiant ni position. */
export function dumpScalars(obj, skip = new Set()) {
  return Object.entries(obj || {})
    .filter(([k, v]) => isScalar(v) && !PRIVATE_KEY.test(k) && !skip.has(k))
    .map(([k, v]) => `${k}: ${typeof v === "number" ? round(v, 3) : cell(v)}`);
}

const demote = (md, by = 1) => {
  let code = false;
  return md.split("\n").map((l) => {
    if (l.startsWith("```")) code = !code;
    return !code && /^#{1,5} /.test(l) ? "#".repeat(by) + l : l;
  }).join("\n");
};

/* ------------------------------ GlycoLab ------------------------------ */

let glycoLoading = null;
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.async = false;
    s.onload = resolve;
    s.onerror = () => reject(new Error("moteur GlycoLab introuvable"));
    document.head.appendChild(s);
  });
}

/** Charge les moteurs de GlycoLab depuis la meme origine, une seule fois. */
export async function loadGlycoLab() {
  if (globalThis.GlycoExport?.fromStorage) return globalThis.GlycoExport;
  if (typeof document === "undefined") throw new Error("GlycoLab indisponible");
  glycoLoading ||= (async () => {
    for (const f of GLYCOLAB_SCRIPTS) await loadScript(new URL(`../glycolab30-pwa/js/${f}`, import.meta.url).href);
  })();
  try {
    await glycoLoading;
  } catch (e) {
    glycoLoading = null;
    throw e;
  }
  if (!globalThis.GlycoExport?.fromStorage) throw new Error("version de GlycoLab trop ancienne");
  return globalThis.GlycoExport;
}

const startMs = (a) => {
  const utc = /Z$|[+-]\d\d:?\d\d$/.test(String(a?.start_date || "")) ? Date.parse(a.start_date) : NaN;
  return Number.isFinite(utc) ? utc : new Date(String(a?.start_date_local || "").slice(0, 19)).getTime();
};

/** Glycemie alignee sur l'axe temps d'une seance (mesure la plus proche, 90 s au plus). */
export function alignGlucose(points, t0, time) {
  if (!points?.length || !Number.isFinite(t0) || !time?.length) return null;
  const out = new Array(time.length).fill(null);
  let j = 0, n = 0;
  for (let i = 0; i < time.length; i++) {
    const ts = t0 + Number(time[i]) * 1000;
    while (j + 1 < points.length && Math.abs(points[j + 1].ts - ts) <= Math.abs(points[j].ts - ts)) j++;
    if (Math.abs(points[j].ts - ts) <= 90000) { out[i] = points[j].g; n++; }
  }
  return n ? out : null;
}

/* ------------------------------ Collecte ------------------------------ */

async function readDebriefs(date, ids) {
  const localDay = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : shiftDate(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`, 0);
  };
  const mine = (e, when) => (e.activity_id ? ids.has(String(e.activity_id)) : localDay(when) === date);
  const [archive, queue] = await Promise.all([listArchiveEntries(), listQueueItems()]);
  return { archive: archive.filter((e) => mine(e, e.recorded_at)), queue: queue.filter((e) => mine(e, e.created_at)) };
}

/**
 * Rassemble tout. Une source absente n'arrete pas le pack : elle est listee dans `missing`.
 */
export async function collectPack({ date = "", athleteId, apiKey, proxyUrl = "", cp, wPrime, glycoState, fetchImpl = globalThis.fetch, onStep = () => {} }) {
  const missing = [];
  const note = (what) => (e) => { missing.push(`${what} : ${e?.message || e}`); return null; };

  let bundle = null;
  if (apiKey) {
    onStep("Lecture d'Intervals.icu...");
    bundle = await fetchDayExportBundle({ athleteId, apiKey, targetDate: date, proxyUrl, includeStreams: true, allowEmpty: true, fetchImpl }).catch(note("Seances Intervals.icu"));
  } else {
    missing.push("Intervals.icu : cle API absente");
  }
  const day = bundle?.date || date;
  if (!day) throw new Error("Aucune journee a exporter : choisissez une date.");
  const sessions = bundle?.sessions || [];
  if (bundle) {
    if (!bundle.wellness) missing.push("Wellness du jour : aucune donnee");
    for (const s of sessions) {
      if (Object.keys(s.streams || {}).length === 0) missing.push(`Flux de « ${s.activity?.name || "seance"} » : indisponibles`);
    }
  }

  let wellnessRange = [], pastActivities = [], events = [];
  if (apiKey) {
    onStep("Reperes des 7 jours precedents...");
    const base = `${resolveIntervalsBaseUrl(proxyUrl)}/athlete/${encodeURIComponent(String(athleteId || "0").trim() || "0")}`;
    const get = (path) => fetchIntervalsJson({ url: base + path, apiKey, fetchImpl });
    const from = shiftDate(day, -REFERENCE_DAYS);
    const [w, a, ev] = await Promise.all([
      get(`/wellness?oldest=${from}&newest=${shiftDate(day, 1)}`).catch(note("Wellness des 7 jours precedents")),
      get(`/activities?oldest=${from}&newest=${shiftDate(day, -1)}`).catch(note("Seances des 7 jours precedents")),
      get(`/events?oldest=${shiftDate(day, 1)}&newest=${shiftDate(day, 2)}`).catch(note("Seances prevues"))
    ]);
    wellnessRange = Array.isArray(w) ? w : [];
    pastActivities = Array.isArray(a) ? a : [];
    events = Array.isArray(ev) ? ev : [];
  }

  onStep("Lecture de GlycoLab et des debriefs...");
  let glyco = null, glycoApi = null;
  try {
    glycoApi = await loadGlycoLab();
    glyco = glycoState || glycoApi.fromStorage();
    if (!glyco) missing.push("GlycoLab : aucune donnee sur cet appareil");
    else glyco = glycoApi.withIntervals(glyco, sessions, wellnessRange);
    if (glyco && !glycoApi.dayStats(glyco, day)) missing.push("Glycemie : aucune mesure ce jour sur cet appareil");
  } catch (e) {
    missing.push(`GlycoLab : ${e.message}`);
  }
  const debriefs = await readDebriefs(day, new Set(sessions.map((s) => String(s.activity?.id)))).catch(note("Debriefs PhysioPulse"));

  // Calculs 1 Hz de PhysioPulse, seance par seance : une seance illisible n'emporte pas les autres
  let maths = null;
  if (sessions.length) {
    onStep("Calculs 1 Hz...");
    const reports = [];
    for (const s of sessions) {
      if (!Object.keys(s.streams || {}).length) continue;
      try {
        const meta = { ...s.activity };
        delete meta.icu_intervals;
        reports.push(analyzeActivity({ meta, intervals: s.activity?.icu_intervals || [], streams: s.streams }, { cp, wPrime }));
      } catch (e) {
        missing.push(`Calculs de « ${s.activity?.name || "seance"} » : ${e.message}`);
      }
    }
    if (reports.length) {
      const summary = buildDailySummary(day, reports, bundle.wellness);
      maths = buildInitialContextPayload({ date: day, wellness: null, day_summary: summary, sessions: reports });
      delete maths.wellness;
    }
  }
  return { day, sessions, wellness: bundle?.wellness || null, wellnessRange, pastActivities, events, glyco, glycoApi, debriefs, maths, missing, cp, wPrime };
}

/* ------------------------------ Redaction ------------------------------ */

function referenceTable(c) {
  const now = new Date(), rows = [];
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  for (let i = -REFERENCE_DAYS; i <= 1; i++) {
    const d = shiftDate(c.day, i);
    const w = c.wellnessRange.find((x) => (x.id || x.date) === d) || {};
    const acts = i === 0 ? c.sessions.map((s) => s.activity || {}) : c.pastActivities.filter((a) => String(a.start_date_local || "").slice(0, 10) === d);
    const sum = (f) => acts.reduce((t, a) => t + (Number(f(a)) || 0), 0);
    const g = c.glyco && c.glycoApi ? c.glycoApi.dayStats(c.glyco, d) : null;
    const pair = (a, b) => (a == null && b == null ? "" : `${a ?? "—"} / ${b ?? "—"}`);
    // Intervals projette CTL et ATL sur les jours a venir : ce ne sont pas des mesures
    if (d > today) continue;
    const row = [
      acts.length ? `${acts.length} (${round(sum((a) => a.moving_time) / 3600, 1)} h)` : "",
      round(sum((a) => a.icu_joules || a.joules) / 1000) === "0" ? "" : round(sum((a) => a.icu_joules || a.joules) / 1000),
      acts.length ? round(sum((a) => a.icu_training_load)) : "",
      round(w.hrv), round(w.restingHR), w.sleepSecs ? round(w.sleepSecs / 3600, 1) : "", round(w.sleepScore),
      pair(w.HandgripGauche, w.HandgripDroit), round(w.PvtMedian),
      w.ctl != null ? `${round(w.ctl)} / ${round(w.atl)}` : "",
      g ? `${g.mean} / ${g.min} / ${g.below70} %` : ""
    ];
    if (row.some((v) => v !== "")) rows.push([i === 0 ? `**${d} (jour J)**` : d, ...row]);
  }
  if (!rows.length) return ["_Aucun repere disponible._"];
  const head = ["Date", "Seances", "Travail (kJ)", "Charge", "HRV", "FC repos", "Sommeil (h)", "Score sommeil", "Handgrip G / D", "PVT median (ms)", "CTL / ATL", "Glycemie moyenne / min / temps < 70"];
  // Colonnes vides sur toute la periode : retirees
  const keep = head.map((_, i) => i === 0 || rows.some((r) => r[i] !== ""));
  const fmt = (r) => `| ${r.filter((_, i) => keep[i]).map(cell).join(" | ")} |`;
  return [fmt(head), `|${keep.filter(Boolean).map(() => "---").join("|")}|`, ...rows.map(fmt)];
}

function debriefLines(d) {
  const out = [];
  for (const e of d?.archive || []) {
    out.push(`### ${cell(e.activity_name || "Debrief")}, ${new Date(e.recorded_at).toLocaleString("fr-FR")}`);
    if (e.summary_short) out.push(`- Resume : ${cell(e.summary_short)}`);
    const fixed = Object.entries(e.fixed || {}).filter(([, v]) => isScalar(v)).map(([k, v]) => `${k}: ${cell(v)}`);
    if (fixed.length) out.push(`- Champs : ${fixed.join(" | ")}`);
    if (e.tags?.length) out.push(`- Etiquettes : ${e.tags.map(cell).join(" ")}`);
    for (const qa of e.adaptive_qa || []) {
      const q = qa?.question ?? qa?.q, r = qa?.answer ?? qa?.reponse ?? qa?.a;
      if (q) out.push(`- ${cell(q)} → ${isScalar(r) ? cell(r) : "sans reponse"}`);
    }
    if (e.transcript) out.push(`- Verbatim : ${cell(e.transcript)}`);
    out.push("");
  }
  for (const e of d?.queue || []) {
    out.push(`- Capture non traitee, ${new Date(e.created_at).toLocaleString("fr-FR")} : ${e.free_text ? cell(e.free_text) : "sans texte"}${e.audio_blob ? " (audio non transcrit, absent du pack)" : ""}`);
  }
  return out;
}

export function buildPackMarkdown(c) {
  const L = [], add = (...x) => L.push(...x);
  const nice = new Date(`${c.day}T12:00:00`).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const stats = c.glyco && c.glycoApi ? c.glycoApi.dayStats(c.glyco, c.day) : null;

  add(`# Pack complet, ${nice}`, "",
    "Toutes les donnees disponibles d'une journee d'un cycliste d'endurance : seances, physiologie, glycemie, alimentation, ressenti.", "",
    "## Consigne pour l'assistant",
    "- Repondre en francais, de facon directe, niveau expert.",
    "- Croiser les sections avant de conclure : glycemie avec intensite, prises et heure ; ressenti avec mesures ; jour J avec les 7 jours precedents.",
    "- Separer ce qui est mesure, declare, estime et inconnu. Ne jamais combler un vide : la liste des donnees manquantes est ci-dessous.",
    "- Une journee ne prouve pas une regle : annoncer le niveau de confiance et ce qui permettrait de trancher.",
    "- Faire les calculs sur les series fournies, pas de tete.",
    "- Finir par : ce qui a marche, ce qui a coince, l'action pour demain, et 3 questions au plus si une reponse changerait l'analyse.", "",
    "## Lire les donnees",
    "- **Mesure** : puissance, FC, ventilation, temperature, glycemie. **Declare** : glucides pris, repas, RPE, ventre, note, debrief. **Estime** : glucides consommes, seuils, W'bal, charge.",
    "- Glycemie en mg/dL, liquide interstitiel : retard de plusieurs minutes sur le sang, erreur plus grande quand elle varie vite.",
    "- `t_s` : secondes depuis le depart de la seance, pauses comprises. Heures locales.",
    "- `CP` et `W'` sont les valeurs enregistrees dans PhysioPulse, peut-etre celles par defaut ; ce n'est pas un test du jour.", "",
    "## Contenu",
    `- Seances : ${c.sessions.length} | Glycemie : ${stats ? `${stats.n} mesures` : "aucune"} | Debriefs : ${(c.debriefs?.archive.length || 0) + (c.debriefs?.queue.length || 0)}`,
    c.missing.length ? `- **Manquant ou illisible :** ${c.missing.map(cell).join(" ; ")}` : "- Aucune source en echec.", "");

  add("## A. Reperes : 7 jours precedents, jour J, lendemain", ...referenceTable(c), "");

  add("## B. Glycemie, alimentation et ressenti (GlycoLab)");
  if (c.glyco && c.glycoApi) add(demote(c.glycoApi.buildMarkdown(c.glyco, c.day, { brief: true })));
  else add("_Donnees GlycoLab absentes de cet appareil._", "");

  add("## C. Debriefs PhysioPulse");
  const deb = debriefLines(c.debriefs);
  add(...(deb.length ? deb : ["_Aucun debrief pour cette journee._"]), "");

  add("## D. Calculs 1 Hz de PhysioPulse");
  if (c.maths) add("Intervalles, derives, seuils estimes et incidents, calcules sur les flux bruts.", "```json", JSON.stringify(c.maths), "```", "");
  else add("_Aucun flux exploitable._", "");

  add("## E. Wellness : champs restants");
  const shown = extractWellnessSummary(c.wellness);
  const rest = dumpScalars(c.wellness, new Set([...Object.keys(shown.native), ...Object.keys(shown.custom)]));
  add(`- Jour J : ${rest.join(" | ") || "rien de plus que la section F"}`);
  const next = c.wellnessRange.find((x) => (x.id || x.date) === shiftDate(c.day, 1));
  add(`- Lendemain : ${dumpScalars(new Date(`${shiftDate(c.day, 1)}T00:00:00`) <= new Date() ? next : null).join(" | ") || "pas encore de donnee"}`);
  const plan = c.events.filter((e) => e.category === "WORKOUT");
  add(`- Prevu dans les 2 jours : ${plan.map((e) => `${String(e.start_date_local).slice(0, 10)} ${cell(e.name)}${e.moving_time ? ` (${round(e.moving_time / 60)} min)` : ""}`).join(" ; ") || "rien d'enregistre"}`, "");

  add("## F. Seances completes");
  const points = c.glyco?.cgmPoints || [];
  const sessions = c.sessions.map(({ activity, streams }) => {
    const { id, ...a } = activity || {};
    const s = { ...streams };
    const len = Math.max(0, ...Object.values(s).map((x) => x.length));
    const g = alignGlucose(points, startMs(a), s.time || Array.from({ length: len }, (_, i) => i));
    if (g) s.glucose_mgdl = g;
    return { activity: a, streams: s };
  });
  add(demote(buildGeminiDayMarkdown({ date: c.day, athleteConfig: { CP_WATTS: c.cp, W_PRIME_J: c.wPrime }, wellness: c.wellness, sessions }), 2));
  sessions.forEach(({ activity }, i) => {
    const all = dumpScalars(activity, SHOWN);
    if (all.length) add(`#### Tous les champs Intervals.icu, seance ${i + 1}`, all.join(" | "), "");
  });

  if (stats) add("## G. Glycemie minute par minute", "```csv", c.glycoApi.buildCsv(c.glyco, c.day).trim(), "```", "");
  return L.join("\n");
}

/** Pack pret a l'emploi : { day, md, missing }. */
export async function buildFullPack(opts = {}) {
  const vault = loadVault();
  const apiKey = opts.apiKey || vault.INTERVALS_API_KEY;
  const c = await collectPack({
    ...opts,
    apiKey,
    athleteId: opts.athleteId || vault.INTERVALS_ATHLETE_ID,
    cp: vault.CP_WATTS,
    wPrime: vault.W_PRIME_J
  });
  let md = buildPackMarkdown(c);
  // Dernier filet : une cle collee par erreur dans une note ne doit pas sortir
  for (const secret of [apiKey, vault.INTERVALS_API_KEY, vault.GEMINI_API_KEY]) if (secret && secret.length >= 8) md = md.replaceAll(secret, "[cle retiree]");
  return { day: c.day, md, missing: c.missing };
}

/* ------------------------------ Boutons ------------------------------ */

/**
 * Branche telecharger / partager / copier. `getOptions()` donne la date et, dans GlycoLab, l'etat en memoire.
 * Partage : Chrome n'accepte qu'un appel dans les secondes qui suivent l'appui. Si la preparation a ete plus longue,
 * le pack reste pret et un second appui le partage.
 */
export function bindPackButtons({ download, share, copy, getOptions, onStatus }) {
  const buttons = [download, share, copy].filter(Boolean);
  const shareLabel = share?.textContent;
  const fileOf = (p) => new File([p.md], `pack-complet-${p.day}.txt`, { type: "text/plain" });
  let ready = null, busy = false;
  if (share) {
    const probe = typeof File !== "undefined" ? new File(["x"], "x.txt", { type: "text/plain" }) : null;
    share.hidden = !(probe && navigator.canShare && navigator.canShare({ files: [probe] }));
  }
  const describe = (p) => `${p.day}, ${Math.round(new Blob([p.md]).size / 1024)} Ko${p.missing.length ? `. Manquant : ${p.missing.join(" ; ")}` : ""}`;

  const send = async (p) => {
    try {
      await navigator.share({ files: [fileOf(p)], title: `Pack complet ${p.day}` });
      ready = null;
      share.textContent = shareLabel;
      onStatus(`Pack partage (${describe(p)}).`, "ok");
    } catch (e) {
      if (e.name === "NotAllowedError") {
        ready = p;
        share.textContent = "Pack pret : partager";
        onStatus("Pack pret. Appuyez encore une fois pour le partager.", "info");
      } else if (e.name !== "AbortError") onStatus(`Partage impossible : ${e.message}`, "crit");
    }
  };

  const run = async (mode) => {
    if (busy) return;
    const options = getOptions();
    if (mode === "share" && ready && (!options.date || ready.day === options.date)) { await send(ready); return; }
    busy = true;
    ready = null;
    if (share) share.textContent = shareLabel;
    buttons.forEach((b) => { b.disabled = true; });
    try {
      const pack = await buildFullPack({ ...options, onStep: (m) => onStatus(m, "info") });
      if (mode === "share") await send(pack);
      else if (mode === "copy") {
        await navigator.clipboard.writeText(pack.md);
        onStatus(`Pack copie (${describe(pack)}).`, "ok");
      } else {
        triggerFileDownload(`pack-complet-${pack.day}.md`, pack.md, "text/markdown;charset=utf-8");
        onStatus(`Pack telecharge (${describe(pack)}).`, "ok");
      }
    } catch (e) {
      onStatus(`Echec du pack : ${e.message}`, "crit");
    } finally {
      busy = false;
      buttons.forEach((b) => { b.disabled = false; });
    }
  };
  download?.addEventListener("click", () => run("download"));
  share?.addEventListener("click", () => run("share"));
  copy?.addEventListener("click", () => run("copy"));
}

/** Dans PhysioPulse seulement : le panneau d'export existe. */
export function initPackPanel() {
  const download = document.getElementById("btn-pack-md");
  const statusEl = document.getElementById("export-gemini-status");
  if (!download || !statusEl) return;
  bindPackButtons({
    download,
    share: document.getElementById("btn-pack-share"),
    copy: document.getElementById("btn-pack-copy"),
    getOptions: () => {
      let proxyUrl = "";
      try { proxyUrl = (localStorage.getItem("PHYSIOPULSE_INTERVALS_PROXY_URL") || "").trim(); } catch { /* stockage bloque */ }
      return { date: (document.getElementById("input-target-date")?.value || "").trim(), proxyUrl };
    },
    onStatus: (msg, tone) => {
      statusEl.hidden = false;
      statusEl.className = `export-gemini-status is-${tone}`;
      statusEl.textContent = msg;
    }
  });
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initPackPanel, { once: true });
  else initPackPanel();
}

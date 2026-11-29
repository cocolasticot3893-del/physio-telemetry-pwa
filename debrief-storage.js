/**
 * Stockage Offline-First IndexedDB pour les debriefs post-sortie PhysioPulse.
 * Base : physiopulse_debrief_db
 * Stores :
 *  - queue   : enregistrements audio/texte bruts ou en attente de synchro (.fit / reseau)
 *  - archive : debriefs valides / synchronises (exportables en .jsonl pour DuckDB/Polars)
 */

const DB_NAME = "physiopulse_debrief_db";
const DB_VERSION = 1;
export const STORE_QUEUE = "queue";
export const STORE_ARCHIVE = "archive";

let dbPromise = null;

function generateId(prefix = "debrief") {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function openDebriefDb() {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB indisponible dans cet environnement."));
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_QUEUE)) {
        const queueStore = db.createObjectStore(STORE_QUEUE, { keyPath: "id" });
        queueStore.createIndex("created_at", "created_at", { unique: false });
        queueStore.createIndex("status", "status", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_ARCHIVE)) {
        const archiveStore = db.createObjectStore(STORE_ARCHIVE, { keyPath: "id" });
        archiveStore.createIndex("recorded_at", "recorded_at", { unique: false });
        archiveStore.createIndex("activity_id", "activity_id", { unique: false });
        archiveStore.createIndex("sync_status", "sync_status", { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error("Impossible d'ouvrir IndexedDB."));
    };
  });

  return dbPromise;
}

function runTx(storeName, mode, operation) {
  return openDebriefDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        let opResult;
        try {
          opResult = operation(store);
        } catch (err) {
          reject(err);
          return;
        }
        if (opResult && typeof opResult === "object" && "onsuccess" in opResult) {
          opResult.onsuccess = () => resolve(opResult.result);
          opResult.onerror = () => reject(opResult.error);
        } else {
          tx.oncomplete = () => resolve(opResult);
          tx.onerror = () => reject(tx.error);
        }
      })
  );
}

/**
 * Sauvegarde immediate d'une capture brute (blob audio + texte libre + metadata) dans `queue`.
 */
export async function saveCaptureToQueue({
  id = null,
  audioBlob = null,
  audioMimeType = null,
  audioDurationSec = 0,
  freeText = "",
  activityId = null,
  activityName = null,
  status = "captured",
  createdAt = new Date().toISOString()
}) {
  const record = {
    id: id || generateId("cap"),
    created_at: createdAt,
    activity_id: activityId ? String(activityId) : null,
    activity_name: activityName || null,
    free_text: String(freeText || "").trim(),
    audio_blob: audioBlob || null,
    audio_mime_type: audioMimeType || audioBlob?.type || null,
    audio_duration_sec: Number(audioDurationSec) || 0,
    status
  };
  await runTx(STORE_QUEUE, "readwrite", (store) => store.put(record));
  return record;
}

export async function listQueueItems() {
  const items = await runTx(STORE_QUEUE, "readonly", (store) => store.getAll());
  return (items || []).sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
}

export async function getQueueItem(id) {
  return runTx(STORE_QUEUE, "readonly", (store) => store.get(id));
}

export async function deleteQueueItem(id) {
  return runTx(STORE_QUEUE, "readwrite", (store) => store.delete(id));
}

/**
 * Sauvegarde un debrief structure dans `archive` (sans blob binaire pour export JSONL propre).
 */
export async function saveArchiveEntry(entry) {
  const now = new Date().toISOString();
  const record = {
    id: entry.id || generateId("arch"),
    version: 1,
    mode: entry.mode || "vocal_auto",
    recorded_at: entry.recorded_at || now,
    updated_at: now,
    activity_id: entry.activity_id ? String(entry.activity_id) : null,
    activity_name: entry.activity_name || null,
    tier: entry.tier ?? null,
    summary_short: String(entry.summary_short || ""),
    transcript: String(entry.transcript || ""),
    fixed: entry.fixed || {},
    tags: Array.isArray(entry.tags) ? entry.tags : [],
    adaptive_qa: Array.isArray(entry.adaptive_qa) ? entry.adaptive_qa : [],
    sync_status: entry.sync_status || "pending_sync",
    sync_error: entry.sync_error || null,
    intervals_description: entry.intervals_description || null
  };
  await runTx(STORE_ARCHIVE, "readwrite", (store) => store.put(record));
  return record;
}

export async function listArchiveEntries() {
  const items = await runTx(STORE_ARCHIVE, "readonly", (store) => store.getAll());
  return (items || []).sort((a, b) => String(b.recorded_at || "").localeCompare(String(a.recorded_at || "")));
}

export async function listPendingArchiveEntries() {
  const all = await listArchiveEntries();
  return all.filter((item) => item.sync_status === "pending_sync");
}

/**
 * Convertit un tableau d'entrees archive en texte JSONL (1 objet JSON par ligne).
 */
export function serializeArchiveToJsonl(entries = []) {
  return (Array.isArray(entries) ? entries : [])
    .map((entry) => JSON.stringify(entry))
    .join("\n");
}

/**
 * Declenche le telechargement de toute l'archive IndexedDB en `.jsonl`.
 */
export async function downloadArchiveJsonl() {
  const entries = await listArchiveEntries();
  const jsonl = serializeArchiveToJsonl(entries);
  const blob = new Blob([jsonl + (jsonl ? "\n" : "")], { type: "application/x-ndjson;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const dateTag = new Date().toISOString().slice(0, 10);

  const a = document.createElement("a");
  a.href = url;
  a.download = `physiopulse-debrief-archive-${dateTag}.jsonl`;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);

  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return entries.length;
}
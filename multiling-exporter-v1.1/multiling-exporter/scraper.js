/* Multiling Cloud Dataset Exporter  (v1.1)
 * Uses the same public JSON API the website uses (lob.bangla.gov.bd).
 *   topic list : /api/language/{id}/{directed|spontaneous|word}/list?page=N
 *   recordings : /api/languages/{id}/collection/{type}/{task_assign_id}/{topic_id}?page=N
 * Record fields: id, sentence (Bangla), english, transcription (IPA), audio (mp3 URL)
 *
 * Output layout (created automatically):
 *   multilingual/<language-slug>/<slug>_<set>_<format>.jsonl|csv
 *   multilingual/<language-slug>/metadata.jsonl
 *   multilingual/<language-slug>/audio/<sentence>.mp3
 */
const API = "https://lob.bangla.gov.bd/api";
const BASE_DIR = "multilingual";   // core folder that holds one sub-folder per language
const CATS = { directed: "directed", spontaneous: "spontaneous", dictionary: "word" };
const CONCURRENCY = 1;      // server rate-limits (HTTP 429); keep sequential
const AUDIO_PARALLEL = 3;
let minGap = 500;           // ms between requests; grows automatically on 429
let nextSlot = 0;
async function throttle() {
  const now = Date.now();
  const wait = Math.max(0, nextSlot - now);
  nextSlot = Math.max(now, nextSlot) + minGap;
  if (wait) await new Promise((r) => setTimeout(r, wait));
}

const $ = (id) => document.getElementById(id);
let stopFlag = false;

// ---------- UI setup ----------
const langBox = $("languages");
const qs = new URLSearchParams(location.search).get("slug");
const preSlug = LANGUAGES.some((l) => l.slug === qs) ? qs : "assamese";
LANGUAGES.slice().sort((a, b) => a.name.localeCompare(b.name)).forEach((l) => {
  const label = document.createElement("label");
  label.className = "chip";
  const input = document.createElement("input");
  input.type = "checkbox"; input.value = l.id; input.dataset.slug = l.slug; input.dataset.name = l.name;
  input.checked = l.slug === preSlug;
  const span = document.createElement("span");
  span.textContent = l.name;
  label.append(input, span);
  langBox.appendChild(label);
});
const langInputs = () => [...langBox.querySelectorAll("input")];
const selectedLanguages = () => langInputs().filter((i) => i.checked)
  .map((i) => ({ id: Number(i.value), slug: i.dataset.slug, name: i.dataset.name }));
$("lang-all").onclick = () => langInputs().forEach((i) => (i.checked = true));
$("lang-none").onclick = () => langInputs().forEach((i) => (i.checked = false));

// progress scope: lets each language / phase report 0-100 locally
let scope = { base: 0, span: 100, tag: "" };
function log(msg) { const el = $("log"); el.textContent += msg + "\n"; el.scrollTop = el.scrollHeight; }
function status(msg, pct) {
  $("status").textContent = (scope.tag ? `[${scope.tag}] ` : "") + msg;
  if (pct != null) $("bar-fill").style.width = Math.min(100, scope.base + (pct * scope.span) / 100) + "%";
}

// ---------- network helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJSON(url, tries = 10) {
  for (let i = 0; i < tries; i++) {
    if (stopFlag) throw new Error("stopped");
    await throttle();
    try {
      const r = await fetch(url);
      if (r.status === 429) {
        const ra = Number(r.headers.get("Retry-After"));
        const wait = (ra > 0 ? ra * 1000 : Math.min(60000, 4000 * 2 ** i));
        minGap = Math.min(4000, Math.round(minGap * 1.5));   // slow down for the rest of the run
        status(`Rate limited (429) — waiting ${Math.round(wait / 1000)}s, gap now ${minGap}ms`);
        await sleep(wait);
        continue;
      }
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      if (j && j.data && !Array.isArray(j.data)) j.data = Object.values(j.data);
      return j;
    } catch (e) {
      if (e.message === "stopped" || i === tries - 1) throw e;
      await sleep(1000 * (i + 1));
    }
  }
  throw new Error("HTTP 429 (gave up after retries)");
}

async function fetchAllPages(urlForPage) {
  const first = await getJSON(urlForPage(1));
  let items = first.data || [];
  const last = first.last_page || 1;
  for (let p = 2; p <= last; p++) {
    if (stopFlag) break;
    const j = await getJSON(urlForPage(p));
    items = items.concat(j.data || []);
  }
  return items;
}

let poolErrors = 0;
async function pool(items, worker, onProgress) {
  let idx = 0, done = 0; poolErrors = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (idx < items.length && !stopFlag) {
      const i = idx++;
      try { await worker(items[i], i); } catch (e) {
        if (e.message === "stopped") break;
        if (++poolErrors <= 5) log(`! item ${i} failed: ${e.message}`); else if (poolErrors === 6) log("! (further errors suppressed)");
      }
      onProgress(++done, items.length);
    }
  }));
}

// ---------- record normalisation ----------
const clean = (s) => (s == null ? "" : String(s).replace(/\s+/g, " ").trim());
function normalise(r, category, langSlug) {
  const topic = clean(r.topic);
  const m = topic.match(/^(.*?)\s*[\(\[](.*?)[\)\]]\s*$/);
  return {
    id: r.id,
    language: langSlug,
    category,                       // directed | spontaneous | dictionary
    topic_id: r.topic_id,
    topic: topic,
    topic_native: m ? clean(m[1]) : topic,
    topic_english: m ? clean(m[2]) : "",
    bangla: clean(r.sentence),      // Bangla rendering of the sentence
    english: clean(r.english),
    ipa: clean(r.transcription),    // phonetic transcription of the spoken dialect
    audio_url: r.audio || "",
    audio_file: "",                 // filled in by assignAudioNames()
    collector: clean(r.collector),
    district: clean(r.district),
  };
}

// ---------- audio file naming ----------
// Turns a sentence into a file name that is legal on Windows, macOS and Linux.
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const MAX_NAME_CHARS = 80, MAX_NAME_BYTES = 180;
const utf8Len = (s) => new TextEncoder().encode(s).length;
function safeName(text) {
  let chars = Array.from(String(text ?? "").normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠﻿]/g, " ")  // control / invisible
    .replace(/[\\/:*?"<>|~]/g, " ")                                                          // illegal in file names
    .replace(/\s+/g, " ").trim()).slice(0, MAX_NAME_CHARS);
  while (chars.length && utf8Len(chars.join("")) > MAX_NAME_BYTES) chars.pop();
  let n = chars.join("").replace(/^[. ]+/, "").replace(/[. ]+$/, "");   // no leading/trailing dots or spaces
  if (RESERVED.test(n)) n = "_" + n;
  return n;
}
function audioExt(url) {
  const m = String(url).split(/[?#]/)[0].match(/\.([a-z0-9]{2,4})$/i);
  const ext = m ? m[1].toLowerCase() : "mp3";
  return ["mp3", "wav", "ogg", "m4a", "flac", "webm", "aac", "opus"].includes(ext) ? ext : "mp3";
}
// Gives every record with audio a unique, readable file name: audio/<sentence>.mp3
// nameBy: english | bangla | ipa | id.  Falls back to the next available text, then to the id.
function assignAudioNames(rows, nameBy) {
  const order = [nameBy, "english", "bangla", "ipa"].filter((k, i, a) => k !== "id" && a.indexOf(k) === i);
  const used = new Set();
  const withAudio = rows.filter((r) => r.audio_url)
    .sort((a, b) => (Number(a.id) - Number(b.id)) || String(a.id).localeCompare(String(b.id)));
  const seen = new Set();
  for (const r of withAudio) {
    if (seen.has(r.id)) continue;   // same record object may be listed twice
    seen.add(r.id);
    let base = "";
    if (nameBy !== "id") for (const k of order) { base = safeName(r[k]); if (base) break; }
    const ext = audioExt(r.audio_url);
    let name = base || String(r.id);
    const key = (n) => `${n}.${ext}`.toLowerCase();   // Windows/macOS are case-insensitive
    if (used.has(key(name))) name = `${base} (${r.id})`;
    for (let n = 2; used.has(key(name)); n++) name = `${base} (${r.id}-${n})`;
    used.add(key(name));
    r.audio_file = `audio/${name}.${ext}`;
  }
  for (const r of rows) if (!r.audio_url) r.audio_file = "";
  return rows;
}

// ---------- scraping ----------
async function scrapeCategory(langId, langSlug, category, base, span) {
  const apiType = CATS[category];
  log(`[${langSlug}/${category}] listing topics...`);
  const topics = await fetchAllPages((p) => `${API}/language/${langId}/${apiType}/list?page=${p}`);
  log(`[${langSlug}/${category}] ${topics.length} topics`);
  const out = new Map();
  let failed = [];
  const doTopic = async (t) => {
    const type = String(t.type || apiType).toLowerCase();
    const recs = await fetchAllPages(
      (p) => `${API}/languages/${langId}/collection/${type}/${t.task_assign_id}/${t.topic_id}?page=${p}`
    );
    for (const r of recs) out.set(r.id, normalise(r, category, langSlug));
  };
  await pool(topics, async (t) => {
    try { await doTopic(t); } catch (e) { if (e.message === "stopped") throw e; failed.push(t); log(`! topic ${t.topic_id} failed (${e.message}) — will retry`); }
  }, (d, n) => {
    status(`${category}: topic ${d}/${n} · ${out.size} records`, base + (d / n) * span);
  });
  // retry pass for failures, after a cool-down
  for (let pass = 1; pass <= 3 && failed.length && !stopFlag; pass++) {
    log(`[${langSlug}/${category}] retry pass ${pass}: ${failed.length} topics (cooling down 20s)`);
    await sleep(20000);
    const again = failed; failed = [];
    for (const t of again) {
      try { await doTopic(t); } catch (e) { failed.push(t); }
    }
  }
  if (failed.length) log(`[${langSlug}/${category}] WARNING: ${failed.length} topics could not be fetched: ${failed.map((t) => t.topic_id).join(", ")}`);
  log(`[${langSlug}/${category}] ${out.size} unique records`);
  return [...out.values()];
}

// ---------- formatters ----------
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
function csv(rows) {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]);
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  return "﻿" + [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n") + "\n";
}
// Hugging Face `audiofolder` format: metadata.jsonl + audio/ ; file_name is relative to metadata.jsonl
const asr = (rows) => jsonl(rows.filter((r) => r.audio_file).map((r) => ({
  file_name: r.audio_file, transcription: r.ipa, bangla: r.bangla, english: r.english,
  id: r.id, category: r.category, language: r.language,
})));
const translation = (rows) => jsonl(rows.filter((r) => r.bangla && r.english).map((r) => ({
  id: r.id, bn: r.bangla, en: r.english, ipa: r.ipa, language: r.language, category: r.category,
})));
const chat = (rows) => jsonl(rows.filter((r) => r.ipa || r.bangla).flatMap((r) => {
  const out = [];
  if (r.bangla && r.english) out.push({ messages: [
    { role: "user", content: `Translate to English: ${r.bangla}` },
    { role: "assistant", content: r.english }] });
  if (r.bangla && r.ipa) out.push({ messages: [
    { role: "user", content: `Write the ${r.language} phonetic (IPA) transcription of: ${r.bangla}` },
    { role: "assistant", content: r.ipa }] });
  return out;
}));

const FORMATS = [
  ["fmt-jsonl", "jsonl", jsonl],
  ["fmt-csv", "csv", csv],
  ["fmt-asr", "asr_metadata", asr],
  ["fmt-trans", "translation", translation],
  ["fmt-chat", "chat", chat],
];

// ---------- small IndexedDB key/value store (scrape cache + remembered folder) ----------
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open("multiling_exporter", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function kvGet(key) {
  const db = await idb();
  return new Promise((res, rej) => {
    const q = db.transaction("kv").objectStore("kv").get(key);
    q.onsuccess = () => res(q.result ?? null);
    q.onerror = () => rej(q.error);
  });
}
async function kvSet(key, val) {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").put(val, key);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}

// ---------- writers ----------
// A writer saves a Blob at a path relative to the core folder, e.g. "assamese/audio/I eat rice.mp3".

// (a) Folder writer: writes straight into a folder the user picked. Sub-folders and file names
//     are created exactly as given — nothing can rename or move the files.
function folderWriter(core, label) {
  const dirs = new Map();
  async function dirFor(parts) {
    const key = parts.join("/");
    if (!dirs.has(key)) {
      dirs.set(key, (async () => {
        let d = core;
        for (const p of parts) d = await d.getDirectoryHandle(p, { create: true });
        return d;
      })());
    }
    return dirs.get(key);
  }
  return {
    kind: "folder",
    where: label,
    async write(path, blob) {
      const parts = path.split("/");
      const file = parts.pop();
      const dir = await dirFor(parts);
      const fh = await dir.getFileHandle(file, { create: true });
      const w = await fh.createWritable();
      try { await w.write(blob); await w.close(); } catch (e) { try { await w.abort(); } catch {} throw e; }
      return `${label}/${path}`;
    },
    async exists(path) {
      try {
        const parts = path.split("/");
        const file = parts.pop();
        const dir = await dirFor(parts);
        const f = await (await dir.getFileHandle(file)).getFile();
        return f.size > 0;
      } catch { return false; }
    },
  };
}

// (b) Downloads writer: uses chrome.downloads, which can only write inside the browser's
//     Downloads folder:  Downloads/multilingual/<language>/...
const pendingNames = new Map();   // blob url -> wanted relative path
let pathWarned = false;
if (typeof chrome !== "undefined" && chrome.downloads && chrome.downloads.onDeterminingFilename) {
  // Re-assert our path at the moment Chrome decides the file name, so the sub-folder and
  // sentence name are kept for every file we start.
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    const want = pendingNames.get(item.url);
    if (want) suggest({ filename: want, conflictAction: "overwrite" });
  });
}
function downloadViaChrome(url, filename) {
  return new Promise((resolve, reject) => {
    let id = null, settled = false;
    const settle = (fn, v) => {
      if (settled) return;
      settled = true;
      chrome.downloads.onChanged.removeListener(onChange);
      pendingNames.delete(url);
      fn(v);
    };
    const probe = () => chrome.downloads.search({ id }, (res) => {
      const it = res && res[0];
      if (!it || it.state === "in_progress") return;
      if (it.state === "complete") {
        const got = String(it.filename || "").replace(/\\/g, "/");
        if (!pathWarned && got && !got.toLowerCase().endsWith("/" + filename.toLowerCase())) {
          pathWarned = true;
          log(`! Chrome saved a file as "${got}" instead of ".../${filename}". Another extension or a browser setting is renaming downloads — switch Save location to "A folder I choose".`);
        }
        chrome.downloads.erase({ id }, () => void chrome.runtime.lastError);   // keep the downloads list tidy (file stays)
        settle(resolve, it.filename || filename);
      } else settle(reject, new Error("download interrupted" + (it.error ? ` (${it.error})` : "")));
    });
    const onChange = (d) => { if (id != null && d.id === id && d.state) probe(); };
    chrome.downloads.onChanged.addListener(onChange);   // listen before starting so a fast finish is never missed
    pendingNames.set(url, filename);
    chrome.downloads.download({ url, filename, saveAs: false, conflictAction: "overwrite" }, (downloadId) => {
      if (chrome.runtime.lastError || downloadId == null) {
        return settle(reject, new Error((chrome.runtime.lastError && chrome.runtime.lastError.message) || "download refused"));
      }
      id = downloadId;
      probe();
    });
  });
}
function downloadsWriter() {
  return {
    kind: "downloads",
    where: `Downloads/${BASE_DIR}`,
    async write(path, blob) {
      // octet-stream stops Chrome from "correcting" the extension (e.g. .jsonl -> .txt) based on the MIME type
      const url = URL.createObjectURL(new Blob([blob], { type: "application/octet-stream" }));
      try { return await downloadViaChrome(url, `${BASE_DIR}/${path}`); }
      finally { URL.revokeObjectURL(url); }
    },
    async exists() { return false; },
  };
}

// ---------- save location ----------
let pickedDir = null;
function showPicked() {
  $("dest-label").textContent = pickedDir
    ? `Saving into: ${pickedDir.name}${pickedDir.name.toLowerCase() === BASE_DIR ? "" : "/" + BASE_DIR}/<language>/`
    : "No folder chosen yet — you will be asked when you start.";
}
async function pickFolder() {
  if (!window.showDirectoryPicker) throw new Error('This browser cannot pick folders — choose "Browser Downloads folder" instead.');
  const h = await window.showDirectoryPicker({ id: "multiling-export", mode: "readwrite", startIn: "downloads" });
  pickedDir = h;
  try { await kvSet("folder", h); } catch {}
  showPicked();
  return h;
}
$("pick").onclick = async () => {
  try { await pickFolder(); $("dest-folder").checked = true; }
  catch (e) { if (e.name !== "AbortError") status(e.message); }
};
kvGet("folder").then((h) => { if (h && !pickedDir) { pickedDir = h; showPicked(); } }).catch(() => {});

// Must be called directly from a click (the folder prompt needs a user gesture).
async function getWriter() {
  if ($("dest-downloads").checked) return downloadsWriter();
  let h = pickedDir;
  if (h) {
    let ok = false;
    try {
      ok = (await h.queryPermission({ mode: "readwrite" })) === "granted" ||
           (await h.requestPermission({ mode: "readwrite" })) === "granted";
    } catch { ok = false; }
    if (!ok) h = null;
  }
  if (!h) h = await pickFolder();
  // If the user picked a folder that is already called "multilingual", use it as the core folder.
  const core = h.name.toLowerCase() === BASE_DIR ? h : await h.getDirectoryHandle(BASE_DIR, { create: true });
  return folderWriter(core, core === h ? h.name : `${h.name}/${BASE_DIR}`);
}

// ---------- audio ----------
async function fetchAudio(url) {
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(url);
      if (res.status === 429) { await sleep(5000 * (i + 1)); continue; }
      if (!res.ok) throw new Error("HTTP " + res.status);
      const blob = await res.blob();
      if (!blob.size) throw new Error("empty file");
      return blob;
    } catch (e) {
      if (i === 3) throw e;
      await sleep(1000 * (i + 1));
    }
  }
  throw new Error("HTTP 429");
}

async function downloadAudio(rows, slug, writer) {
  const seen = new Set();
  let todo = rows.filter((r) => r.audio_url && r.audio_file && !seen.has(r.id) && seen.add(r.id));
  const total = todo.length;
  log(`[${slug}] downloading ${total} audio files into ${writer.where}/${slug}/audio/ (${AUDIO_PARALLEL} at a time)...`);
  let okCount = 0, skipped = 0, shown = 0, lastErr = "";
  for (let pass = 1; pass <= 3 && todo.length && !stopFlag; pass++) {
    if (pass > 1) { log(`[${slug}] audio retry pass ${pass}: ${todo.length} files (cooling down 15s)`); await sleep(15000); }
    const failed = [];
    let idx = 0;
    await Promise.all(Array.from({ length: AUDIO_PARALLEL }, async () => {
      while (idx < todo.length && !stopFlag) {
        const r = todo[idx++];
        const path = `${slug}/${r.audio_file}`;
        try {
          if (await writer.exists(path)) skipped++;
          else { await writer.write(path, await fetchAudio(r.audio_url)); await sleep(100); }
          okCount++;
        } catch (e) {
          failed.push(r); lastErr = e.message;
          if (pass === 3 && ++shown <= 10) log(`! ${r.audio_file} (id ${r.id}) failed: ${e.message}`);
        }
        status(`audio ${okCount}/${total} done` + (skipped ? ` · ${skipped} already there` : "") + (failed.length ? ` · ${failed.length} failed` : ""), total ? (okCount / total) * 100 : 100);
      }
    }));
    todo = failed;
  }
  log(`[${slug}] audio finished: ${okCount}/${total} saved` + (skipped ? ` (${skipped} were already there)` : "") +
      (todo.length && !stopFlag ? `, ${todo.length} failed — last error: ${lastErr} (run "Audio only" again)` : ""));
}

// ---------- cache of last scrape (lets you re-run audio without re-scraping) ----------
const cacheKey = (slug) => `multiling_cache_${slug}`;
async function saveCache(slug, rows) { try { await kvSet(cacheKey(slug), rows); } catch (e) { log("cache skipped: " + e.message); } }
async function loadCache(slug) {
  try { const rows = await kvGet(cacheKey(slug)); if (rows) return rows; } catch {}
  try { return JSON.parse(localStorage.getItem(cacheKey(slug)) || "null"); } catch { return null; }   // caches from v1.0
}

// ---------- main ----------
function begin() {
  stopFlag = false; pathWarned = false;
  $("start").disabled = true; $("audio-only").disabled = true; $("stop").disabled = false; $("log").textContent = "";
  scope = { base: 0, span: 100, tag: "" };
}
function finish() { $("start").disabled = false; $("audio-only").disabled = false; $("stop").disabled = true; scope = { base: 0, span: 100, tag: "" }; }

async function openWriter() {
  try { return await getWriter(); }
  catch (e) {
    status(e.name === "AbortError" ? "No folder chosen — nothing was exported." : "Cannot open the save location: " + e.message);
    return null;
  }
}

async function exportLanguage(lang, cats, writer, nameBy, wantAudio) {
  const slug = lang.slug;
  const metaShare = wantAudio ? 40 : 100;   // % of this language's progress used by the metadata scrape
  const data = {};
  for (let i = 0; i < cats.length; i++) {
    if (stopFlag) break;
    data[cats[i]] = await scrapeCategory(lang.id, slug, cats[i], (i / cats.length) * metaShare, metaShare / cats.length);
  }
  const sets = { ...data };
  if (Object.keys(data).length > 1) sets.full_archive = Object.values(data).flat();
  const everything = sets.full_archive || Object.values(data).flat();
  assignAudioNames(everything, nameBy);
  await saveCache(slug, everything);

  for (const [name, rows] of Object.entries(sets)) {
    for (const [chk, label, fn] of FORMATS) {
      if (!$(chk).checked || label === "asr_metadata") continue;
      const ext = label === "csv" ? "csv" : "jsonl";
      const file = `${slug}_${name}_${label}.${ext}`;
      const fullPath = await writer.write(`${slug}/${file}`, new Blob([fn(rows)], { type: "text/plain;charset=utf-8" }));
      log(`saved ${fullPath} (${rows.length} rows)`);
    }
  }
  // ASR metadata lives next to audio/ so file_name paths resolve (HF audiofolder: point at this folder)
  if ($("fmt-asr").checked) {
    const fullPath = await writer.write(`${slug}/metadata.jsonl`, new Blob([asr(everything)], { type: "text/plain;charset=utf-8" }));
    log(`saved ${fullPath} (${everything.filter((r) => r.audio_file).length} rows) — audiofolder root`);
  }
  if (wantAudio && !stopFlag) {
    scope = { ...scope, base: scope.base + (scope.span * metaShare) / 100, span: (scope.span * (100 - metaShare)) / 100 };
    await downloadAudio(everything, slug, writer);
  }
}

async function run() {
  const langs = selectedLanguages();
  const cats = Object.keys(CATS).filter((c) => $("cat-" + c).checked);
  if (!langs.length) return status("Select at least one language.");
  if (!cats.length) return status("Select at least one content type.");
  const writerPromise = openWriter();   // first thing after the click, so the folder prompt is allowed
  begin();
  const writer = await writerPromise;
  if (!writer) return finish();
  const nameBy = $("name-by").value, wantAudio = $("audio").checked;
  log(`Saving to ${writer.where}/<language>/`);
  let failures = 0;
  for (let i = 0; i < langs.length && !stopFlag; i++) {
    scope = { base: (i / langs.length) * 100, span: 100 / langs.length, tag: langs.length > 1 ? `${i + 1}/${langs.length} ${langs[i].name}` : langs[i].name };
    try { await exportLanguage(langs[i], cats, writer, nameBy, wantAudio); }
    catch (e) { failures++; log(`[${langs[i].slug}] ERROR: ${e.message}`); }
  }
  scope = { base: 0, span: 100, tag: "" };
  status(stopFlag ? "Stopped — partial data saved." : failures ? `Finished with ${failures} language(s) failing — see the log.` : `Done ✔ — check ${writer.where}/`, 100);
  finish();
}

async function audioOnly() {
  const langs = selectedLanguages();
  if (!langs.length) return status("Select at least one language.");
  const writerPromise = openWriter();
  begin();
  const writer = await writerPromise;
  if (!writer) return finish();
  const nameBy = $("name-by").value;
  let failures = 0;
  for (let i = 0; i < langs.length && !stopFlag; i++) {
    const lang = langs[i];
    scope = { base: (i / langs.length) * 100, span: 100 / langs.length, tag: langs.length > 1 ? `${i + 1}/${langs.length} ${lang.name}` : lang.name };
    try {
      let rows = await loadCache(lang.slug);
      let metaShare = 0;
      if (rows) log(`[${lang.slug}] using cached scrape: ${rows.length} records`);
      else {
        log(`[${lang.slug}] no cached scrape yet — scraping metadata first (one-time)...`);
        metaShare = 40;
        const cats = Object.keys(CATS);
        rows = [];
        for (let c = 0; c < cats.length && !stopFlag; c++) rows.push(...await scrapeCategory(lang.id, lang.slug, cats[c], (c / cats.length) * metaShare, metaShare / cats.length));
        if (stopFlag) break;
        await saveCache(lang.slug, rows);
      }
      assignAudioNames(rows, nameBy);
      // keep the name -> sentence mapping next to the audio, so files can always be matched back
      const mapPath = await writer.write(`${lang.slug}/metadata.jsonl`, new Blob([asr(rows)], { type: "text/plain;charset=utf-8" }));
      log(`saved ${mapPath}`);
      scope = { ...scope, base: scope.base + (scope.span * metaShare) / 100, span: (scope.span * (100 - metaShare)) / 100 };
      await downloadAudio(rows, lang.slug, writer);
    } catch (e) { failures++; log(`[${lang.slug}] ERROR: ${e.message}`); }
  }
  scope = { base: 0, span: 100, tag: "" };
  status(stopFlag ? "Stopped." : failures ? `Finished with ${failures} language(s) failing — see the log.` : `Audio done ✔ — check ${writer.where}/`, 100);
  finish();
}

$("start").onclick = run;
$("audio-only").onclick = audioOnly;
$("stop").onclick = () => { stopFlag = true; status("Stopping..."); };

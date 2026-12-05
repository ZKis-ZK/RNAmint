/* CGE integrity: page logic.
   Reads the files in the browser, sends them to the analysis worker (Python in
   Pyodide), and draws the traces with the fitted peaks. No data leaves the page. */

"use strict";

(() => {
  const PYODIDE_URL = "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/";
  const ASSETS = "0.4.0";      // added to the addresses of worker.js and cge_core.py, so that a browser never mixes versions
  const SETTINGS_KEY = "cge-settings-v4";   // a new key with each new standard method: saved settings start from the standard again
  const DOWNLOADS_KEY = "cge-downloads-v3";   // file formats and picture resolution of the downloads
  const REPLICATE_LIMIT = 5;                  // wells with the same name that differ by more than this many points are marked
  const SVG_NS = "http://www.w3.org/2000/svg";
  const FONT = "'Plus Jakarta Sans', Arial, Helvetica, sans-serif";
  const PICTURE_FONT = "Arial, Helvetica, sans-serif";   // downloaded pictures do not depend on the font of the page
  const COLOR = {
    trace: "#29333f", fit: "#5b6b7a", base: "#7c8b98", prosize: "#29333f",
    band: "#e9f4f2", bandEdge: "#4a8880", grid: "#e7ecef", axis: "#b8c4cc", text: "#4a5a68", ink: "#29333f",
  };
  // One colour for each fitted peak: the main peak is always the first, the others follow in order of size.
  const PEAK_COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
  const PEAK_NAMES = ["Main peak", "Full-length RNA", "Circular RNA", "Linear precursor", "Nicked RNA", "Fragment", "Shoulder", "Aggregate"];
  // What "integrity" means. The first two are calculated from the trace; the third is read from ProSize's peak table.
  const DEFINITIONS = {
    size: "main peak ÷ all signal in the window, areas over size (as in the RNAbox manuscript)",
    time: "main peak ÷ all signal in the window, areas over migration time",
    prosize: "from ProSize's peak table: 100 % − the peaks shorter than the main peak",
  };
  const NO_TABLE = "no ProSize peak table for this well: add the Peak Table file of the run, or choose another integrity definition";
  const RESULT_FORMATS = { xlsx: "Excel (.xlsx)", csv: "CSV (.csv)" };
  const IMAGE_FORMATS = { png: "PNG (.png)", jpeg: "JPEG (.jpg)", tiff: "TIFF (.tiff)", svg: "SVG (.svg)" };
  const IMAGE_DPI = [100, 200, 300, 400, 500, 600, 800, 1000, 1200];
  const PLOT_UNITS_PER_INCH = 150;            // the plot is drawn 1000 units wide: the picture is 169 mm wide at every resolution

  const $ = (id) => document.getElementById(id);
  const state = {
    info: null,          // version, defaults and presets from the Python core
    files: [],           // loaded files with their traces and results
    overrides: {},       // fileId -> column -> choices made for one sample
    labels: {},          // fileId -> column -> names the user gave to peaks: [{ size, label }]
    tables: [],          // ProSize peak tables that wait for their electropherogram file
    show: { signal: true, fit: true, prosize: true },     // what the plot shows
    downloads: { results: "xlsx", image: "png", dpi: 200 },   // file formats and picture resolution of the downloads
    selected: null,      // { fileId, column }
    settings: {},        // settings sent to the analysis
    view: "window",
    zoom: 1,
    queue: [],           // files dropped before the engine was ready
  };

  // ---------------------------------------------------------------- helpers

  function el(tag, attributes, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? "" : value);
    }
    for (const child of children) {
      if (child === null || child === undefined) continue;
      node.append(child);
    }
    return node;
  }

  function svgEl(tag, attributes, text) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attributes || {})) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const whole = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 });
  const oneDecimal = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const fmtSize = (v) => (v === null || v === undefined ? "–" : whole.format(v));
  const fmtPercent = (v) => (v === null || v === undefined ? "–" : oneDecimal.format(v));
  const isFitted = (r) => r && (r.status === "ok" || r.status === "flagged");
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function sizeAt(x, position) {
    const p = clamp(position, 0, x.length - 1);
    const i = Math.min(Math.floor(p), x.length - 2);
    return x[i] + (x[i + 1] - x[i]) * (p - i);
  }

  function indexOfSize(x, size) {
    let lo = 0, hi = x.length - 1;
    if (size <= x[0]) return 0;
    if (size >= x[hi]) return hi;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (x[mid] <= size) lo = mid; else hi = mid;
    }
    return lo + (size - x[lo]) / ((x[hi] - x[lo]) || 1);
  }

  function showMessage(text, kind) {
    const box = el("div", { class: "cge-message " + (kind || "error") },
      el("span", { text }),
      el("button", { type: "button", class: "link-button", "aria-label": "Dismiss", text: "Dismiss", onclick: () => box.remove() }));
    $("messages").append(box);
    return box;
  }

  // ----------------------------------------------------------------- engine

  let worker = null;
  let nextCall = 1;
  const pending = new Map();
  let engineReady = false;

  function call(action, payload) {
    return new Promise((resolve, reject) => {
      const id = nextCall++;
      pending.set(id, { resolve, reject });
      worker.postMessage(Object.assign({ id, action }, payload || {}));
    });
  }

  async function startEngine() {
    const status = $("engine-status");
    try {
      const [workerText, source] = await Promise.all([
        fetch("worker.js?v=" + ASSETS).then((r) => { if (!r.ok) throw new Error("worker.js"); return r.text(); }),
        fetch("cge_core.py?v=" + ASSETS).then((r) => { if (!r.ok) throw new Error("cge_core.py"); return r.text(); }),
      ]);
      // A worker started from a blob follows this page's content security policy.
      worker = new Worker(URL.createObjectURL(new Blob([workerText], { type: "text/javascript" })));
      worker.onmessage = (event) => {
        const { id, ok, result, error } = event.data;
        const waiting = pending.get(id);
        if (!waiting) return;
        pending.delete(id);
        if (ok) waiting.resolve(result); else waiting.reject(new Error(error));
      };
      worker.onerror = (event) => {
        status.textContent = "The analysis engine stopped: " + (event.message || "unknown error") + ". Reload the page.";
        status.classList.add("error");
      };
      state.info = await call("start", { pyodideUrl: PYODIDE_URL, source });
      engineReady = true;
      loadSettings();
      $("version-tag").textContent = "beta " + state.info.version;
      $("about-version").textContent = "Version " + state.info.version + ".";
      status.textContent = "";
      status.hidden = true;
      document.body.classList.add("engine-ready");
      const waiting = state.queue.splice(0);
      for (const job of waiting) await job();
    } catch (error) {
      status.textContent = "The analysis engine could not be loaded (" + error.message +
        "). Check the internet connection, or ask IT to allow cdn.jsdelivr.net, then reload the page.";
      status.classList.add("error");
    }
  }

  function whenReady(job) {
    if (engineReady) return job();
    $("engine-status").textContent = "Loading the analysis engine… your files will be analysed as soon as it is ready.";
    state.queue.push(job);
    return null;
  }

  // --------------------------------------------------------------- settings

  function defaultSettings() {
    const d = state.info.defaults;
    return {
      rna_type: "auto", window_lower: null, window_upper: null, fit_neighbours: d.fit_neighbours,
      peak_prominence: d.peak_prominence, fit_level: d.fit_level, peak_tail: d.peak_tail, definition: d.area_axis,
      min_size_nt: d.min_size_nt, min_peak_rfu: d.min_peak_rfu,
    };
  }

  /* The settings that differ from the standard method (the RNA type is a choice, not a setting). */
  function changedSettings() {
    const d = defaultSettings();
    return Object.keys(d).filter((k) => k !== "rna_type" && state.settings[k] !== d[k]);
  }

  function loadSettings() {
    state.settings = defaultSettings();
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null");
      if (saved && typeof saved === "object") {
        for (const key of Object.keys(state.settings)) {
          if (key in saved) state.settings[key] = saved[key];
        }
      }
    } catch (error) { /* no saved settings */ }
    writeSettingsToForm();
  }

  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings)); } catch (error) { /* private mode */ }
  }

  function writeSettingsToForm() {
    const s = state.settings;
    $("type-all").value = s.rna_type;
    $("set-window-lower").value = s.window_lower === null ? "" : s.window_lower;
    $("set-window-upper").value = s.window_upper === null ? "" : s.window_upper;
    $("set-neighbours").checked = !!s.fit_neighbours;
    $("set-prominence").value = s.peak_prominence;
    $("set-fit-level").value = s.fit_level;
    $("set-peak-shape").value = s.peak_tail ? "tail" : "gaussian";
    $("set-definition").value = s.definition in DEFINITIONS ? s.definition : defaultSettings().definition;
    $("set-min-size").value = s.min_size_nt;
    $("set-min-peak").value = s.min_peak_rfu;
    markChangedSettings();
  }

  function readSettingsFromForm() {
    const d = defaultSettings();
    const number = (id, fallback, lo, hi) => {
      const raw = $(id).value.trim();
      if (raw === "") return fallback;
      const v = Number(raw);
      return Number.isFinite(v) ? clamp(v, lo, hi) : fallback;
    };
    state.settings = {
      rna_type: $("type-all").value,
      window_lower: number("set-window-lower", null, 0, 0.95),
      window_upper: number("set-window-upper", null, 1.02, 20),
      fit_neighbours: $("set-neighbours").checked,
      peak_prominence: number("set-prominence", d.peak_prominence, 1, 50),
      fit_level: number("set-fit-level", d.fit_level, 20, 90),
      peak_tail: $("set-peak-shape").value !== "gaussian",
      definition: $("set-definition").value,
      min_size_nt: number("set-min-size", d.min_size_nt, 0, 1000),
      min_peak_rfu: number("set-min-peak", d.min_peak_rfu, 0, 100000),
    };
    saveSettings();
    markChangedSettings();
  }

  function markChangedSettings() {
    const changed = changedSettings().length;
    $("settings-button").textContent = changed ? "Settings (" + changed + " changed)" : "Settings";
    const note = $("method-note");
    note.textContent = "";
    note.classList.toggle("custom", changed > 0);
    if (changed) {
      note.append(el("span", { class: "chip st-check" }, el("span", { class: "chip-symbol", "aria-hidden": "true", text: "!" }), "Custom settings"),
        el("span", { text: changed + (changed === 1 ? " setting differs" : " settings differ") + " from the standard method, so the results cannot be compared with results from the standard method." }),
        el("button", { type: "button", class: "link-button", text: "Back to the standard method", onclick: resetSettings }));
    } else {
      note.append(el("span", { class: "chip st-ok" }, el("span", { class: "chip-symbol", "aria-hidden": "true", text: "✓" }), "Standard method " + state.info.version),
        el("span", { text: "Every sample is analysed with the same fixed rules." }));
    }
  }

  function resetSettings() {
    const type = state.settings.rna_type;
    state.settings = defaultSettings();
    state.settings.rna_type = type;
    writeSettingsToForm();
    saveSettings();
    reanalyseAll();
  }

  let reanalyseTimer = null;
  function settingsChanged() {
    readSettingsFromForm();
    clearTimeout(reanalyseTimer);
    reanalyseTimer = setTimeout(reanalyseAll, 250);
  }

  // ------------------------------------------------------------------ files

  let fileCounter = 0;

  async function addFile(name, text) {
    const id = "f" + (++fileCounter);
    let loaded;
    try {
      loaded = await call("load", { fileId: id, fileName: name, text });
    } catch (error) {
      showMessage(name + ": " + error.message);
      return;
    }
    const file = { id, name, axis: loaded.axis, axisLabel: loaded.axis_label, x: loaded.x, traces: loaded.traces, results: new Map(), prosize: null };
    state.files.push(file);
    if (file.axis === "time") {
      showMessage(name + ": this export has time on the x-axis, so the samples cannot be analysed. " +
        "Export the electropherogram from ProSize again with the size (nt) on the x-axis.", "warning");
    } else if (file.axis === "size_bp") {
      showMessage(name + ": the sizes are in bp (a DNA method). The file is analysed in the same way; read nt as bp.", "warning");
    }
    await analyseFile(file);
    attachTables();
    if (!state.selected) selectFirst();
    render();
  }

  /* ProSize peak tables. A table belongs to the electropherogram file of the same run. */
  const runOf = (name) => name.replace(/\.csv$/i, "").replace(/\s*(electropherogram|peak table)\s*$/i, "").trim().toLowerCase();

  async function addPeakTable(name, text) {
    let table;
    try {
      table = await call("peaktable", { fileName: name, text });
    } catch (error) {
      showMessage(name + ": " + error.message);
      return;
    }
    state.tables.push(table);
    if (!attachTables()) {
      table.notice = showMessage(name + ": this is a ProSize peak table. It will be shown when you add the electropherogram file of the same run.", "warning");
    }
    render();
  }

  function attachTables() {
    let attached = 0;
    state.tables = state.tables.filter((table) => {
      const wells = Object.keys(table.wells);
      const fits = (file) => wells.length > 0 && wells.every((w) => file.traces.some((t) => t.well === w &&
        (t.sample || "").trim().toLowerCase() === (table.wells[w].sample || "").trim().toLowerCase()));
      const sameRun = state.files.filter((f) => runOf(f.name) === runOf(table.file));
      const candidates = sameRun.length ? sameRun : state.files.filter(fits);
      if (candidates.length !== 1) return true;
      candidates[0].prosize = table;
      applyDefinition(candidates[0]);
      if (table.notice) table.notice.remove();
      attached++;
      return false;
    });
    return attached;
  }

  /* The settings as the analysis takes them: the integrity definition sets the axis that areas are taken over. */
  function analysisSettings() {
    const { definition, ...rest } = state.settings;
    return { ...rest, area_axis: definition === "time" ? "time" : "size" };
  }

  /* The integrity by the chosen definition. With "prosize" it is read from ProSize's peak table (100 % minus the
     peaks shorter than the main peak); a well without a peak table has no value then. */
  function applyDefinition(file) {
    for (const trace of file.traces) {
      const r = file.results.get(trace.column);
      if (!isFitted(r)) continue;
      if (r.fitted === undefined) r.fitted = { integrity: r.integrity_percent, flags: r.flags.length };
      r.flags = r.flags.filter((flag) => flag !== NO_TABLE);
      r.integrity_percent = r.fitted.integrity;
      if (state.settings.definition === "prosize") {
        const table = prosizeSummary(file, trace, r);
        r.integrity_percent = table ? 100 - table.shorter : null;
        if (!table) r.flags.push(NO_TABLE);
      }
      r.status = r.flags.length ? "flagged" : "ok";
    }
  }

  async function analyseFile(file) {
    const results = await call("analyse", { fileId: file.id, settings: analysisSettings(), overrides: state.overrides[file.id] || {} });
    file.results = new Map(results.map((r) => [r.column, r]));
    applyDefinition(file);
  }

  async function analyseOne(file, column) {
    const results = await call("analyse", { fileId: file.id, settings: analysisSettings(), overrides: state.overrides[file.id] || {}, column });
    for (const r of results) file.results.set(r.column, r);
    applyDefinition(file);
  }

  async function reanalyseAll() {
    if (!engineReady) return;
    document.body.classList.add("busy");
    try {
      for (const file of state.files) await analyseFile(file);
    } catch (error) {
      showMessage("The analysis failed: " + error.message);
    }
    document.body.classList.remove("busy");
    render();
  }

  function selectFirst() {
    for (const file of state.files) {
      for (const trace of file.traces) {
        if (isFitted(file.results.get(trace.column))) { state.selected = { fileId: file.id, column: trace.column }; return; }
      }
    }
    const file = state.files[0];
    if (file && file.traces.length) state.selected = { fileId: file.id, column: file.traces[0].column };
  }

  function removeFile(file) {
    state.files = state.files.filter((f) => f !== file);
    delete state.overrides[file.id];
    delete state.labels[file.id];
    call("forget", { fileId: file.id }).catch(() => {});
    if (state.selected && state.selected.fileId === file.id) { state.selected = null; selectFirst(); }
    render();
  }

  function handleFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    whenReady(async () => {
      document.body.classList.add("busy");
      for (const f of files) {
        try {
          const text = await f.text();
          if (text.slice(0, 5000).includes("Peak ID")) await addPeakTable(f.name, text);
          else await addFile(f.name, text);
        } catch (error) {
          showMessage(f.name + ": " + error.message);
        }
      }
      document.body.classList.remove("busy");
    });
  }

  function loadDemo() {
    whenReady(async () => {
      const demo = await call("demo");
      await addFile("Example data (artificial).csv", demo.text);
    });
  }

  // -------------------------------------------------------------- overrides

  function overrideOf(fileId, column, create) {
    if (!state.overrides[fileId]) {
      if (!create) return null;
      state.overrides[fileId] = {};
    }
    if (!state.overrides[fileId][column]) {
      if (!create) return null;
      state.overrides[fileId][column] = {};
    }
    return state.overrides[fileId][column];
  }

  async function setOverride(file, column, changes) {
    const o = overrideOf(file.id, column, true);
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) delete o[key]; else o[key] = value;
    }
    if (!Object.keys(o).length) delete state.overrides[file.id][column];
    try {
      await analyseOne(file, column);
    } catch (error) {
      showMessage("The analysis failed: " + error.message);
    }
    render();
  }

  function current() {
    if (!state.selected) return null;
    const file = state.files.find((f) => f.id === state.selected.fileId);
    if (!file) return null;
    const trace = file.traces.find((t) => t.column === state.selected.column);
    if (!trace) return null;
    return { file, trace, result: file.results.get(trace.column) };
  }

  // ------------------------------------------------- names and colours of peaks

  /* Name and colour of each fitted peak of a sample, in the order of result.peaks (by size).
     The same names and colours are used in the plot, the peak table and the downloads. */
  function describePeaks(file, column, result) {
    const saved = ((state.labels[file.id] || {})[column] || []).slice();
    let others = 0;
    return result.peaks.map((p) => {
      const standard = p.main ? "Main peak" : (p.shoulder ? "Shoulder " : "Other peak ") + (others + 1);
      const color = p.main ? PEAK_COLORS[0] : PEAK_COLORS[1 + (others % (PEAK_COLORS.length - 1))];
      if (!p.main) others++;
      const k = saved.findIndex((entry) => Math.abs(entry.size - p.size_nt) <= 0.04 * p.size_nt);
      const label = k >= 0 ? saved.splice(k, 1)[0].label : standard;
      return { label, standard, named: k >= 0, color };
    });
  }

  function setPeakName(file, column, peak, standard, text) {
    const name = text.trim();
    if (!state.labels[file.id]) state.labels[file.id] = {};
    const list = (state.labels[file.id][column] || []).filter((entry) => Math.abs(entry.size - peak.size_nt) > 0.04 * peak.size_nt);
    if (name && name !== standard) list.push({ size: peak.size_nt, label: name });
    if (list.length) state.labels[file.id][column] = list; else delete state.labels[file.id][column];
    render();
  }

  const hasNames = (file, column) => !!((state.labels[file.id] || {})[column] || []).length;

  /* The peaks that ProSize found in a well (without the markers), if its peak table was added. */
  function prosizePeaks(file, trace) {
    const well = file.prosize && file.prosize.wells[trace.well];
    return well ? well.peaks.filter((p) => !p.marker) : null;
  }

  /* ProSize's peak table in three numbers: its peak at the main peak, and the peaks shorter and longer than it
     (percent of all its peaks). ProSize counts the peaks it marks, not the signal between them. */
  function prosizeSummary(file, trace, result) {
    const peaks = (prosizePeaks(file, trace) || []).filter((p) => p.percent !== null && p.size_nt !== null);
    if (!peaks.length || !isFitted(result)) return null;
    const size = result.main_size_nt;
    const around = peaks.filter((p) => p.from_nt !== null && p.from_nt <= size && size <= p.to_nt);
    const main = (around.length ? around : peaks).reduce((best, p) => (Math.abs(p.size_nt - size) < Math.abs(best.size_nt - size) ? p : best));
    if (Math.abs(main.size_nt - size) > 0.15 * size) return null;        // ProSize has no peak where the main peak is
    const share = (list) => list.reduce((total, p) => total + p.percent, 0);
    return { main: main.percent, shorter: share(peaks.filter((p) => p.size_nt < main.size_nt)), longer: share(peaks.filter((p) => p.size_nt > main.size_nt)) };
  }

  /* What the plot shows, as a list for the legend. */
  function legendItems(file, trace, result, show) {
    const items = [];
    const fitted = isFitted(result);
    if (show.signal) items.push({ kind: "line", color: COLOR.trace, text: "Measured signal" });
    if (fitted && show.fit) {
      const names = describePeaks(file, trace.column, result);
      result.peaks.forEach((p, k) => items.push({ kind: "fill", color: names[k].color, text: names[k].label + " (" + whole.format(p.size_nt) + " nt)" }));
      items.push({ kind: "thick", color: COLOR.fit, text: "Sum of the fitted peaks" });
      items.push({ kind: "dash", color: COLOR.base, text: "Baseline" });
      items.push({ kind: "band", color: COLOR.band, text: "Analysis window" });
    }
    if (show.prosize && prosizePeaks(file, trace)) items.push({ kind: "prosize", color: COLOR.prosize, text: "ProSize peaks (from its peak table)" });
    return items;
  }

  // ------------------------------------------------------------------ table

  const STATUS = {
    ok: { label: "OK", symbol: "✓", cls: "st-ok" },
    flagged: { label: "Check", symbol: "!", cls: "st-check" },
    no_peak: { label: "No peak", symbol: "–", cls: "st-none" },
    skipped: { label: "Skipped", symbol: "–", cls: "st-none" },
  };

  function statusChip(result) {
    const s = STATUS[result ? result.status : "skipped"] || STATUS.skipped;
    return el("span", { class: "chip " + s.cls }, el("span", { class: "chip-symbol", "aria-hidden": "true", text: s.symbol }), s.label);
  }

  function typeCell(file, trace, result) {
    if (!isFitted(result)) return el("td", { class: "muted", text: "–" });
    const o = overrideOf(file.id, trace.column);
    const chosen = (o && o.rna_type) || (state.settings.rna_type !== "auto");
    const select = el("select", { class: "type-select", "aria-label": "RNA type of " + trace.column });
    for (const type of state.info.types) select.append(el("option", { value: type, text: type }));
    select.value = result.rna_type;
    select.addEventListener("click", (event) => event.stopPropagation());
    select.addEventListener("change", () => setOverride(file, trace.column, { rna_type: select.value }));
    const cell = el("td", {}, select);
    if (!chosen) {
      select.title = "Guessed: " + result.type_reason + ".";
      if (!result.type_confident) {
        cell.append(el("span", { class: "guess guess-unsure", title: "Guessed: " + result.type_reason + ".", text: "check" }));
      }
    }
    return cell;
  }

  function renderTable() {
    const body = $("sample-rows");
    body.textContent = "";
    for (const file of state.files) {
      const count = file.traces.length;
      body.append(el("tr", { class: "file-row" },
        el("th", { colspan: "6", scope: "colgroup" },
          el("span", { class: "file-name", text: file.name }),
          el("span", { class: "muted", text: " · " + count + (count === 1 ? " sample" : " samples") + (file.prosize ? " · with ProSize peak table" : "") }),
          el("button", { type: "button", class: "link-button file-remove", text: "Remove", onclick: () => removeFile(file) }))));
      for (const trace of file.traces) {
        const result = file.results.get(trace.column);
        const selected = state.selected && state.selected.fileId === file.id && state.selected.column === trace.column;
        const edited = !!overrideOf(file.id, trace.column);
        const row = el("tr", { class: "sample-row" + (selected ? " selected" : ""), tabindex: "0", "aria-selected": selected ? "true" : "false" },
          el("td", { class: "col-status" }, statusChip(result)),
          el("td", { text: trace.well || "–" }),
          el("td", { class: "sample-name" }, trace.sample || trace.column, edited ? el("span", { class: "edited", title: "You changed the analysis of this sample.", text: "edited" }) : null),
          typeCell(file, trace, result),
          el("td", { class: "num", text: isFitted(result) ? fmtSize(result.main_size_nt) : "–" }),
          el("td", { class: "num strong", text: isFitted(result) ? fmtPercent(result.integrity_percent) : "–" }));
        const pick = () => { state.selected = { fileId: file.id, column: trace.column }; render(); };
        row.addEventListener("click", pick);
        row.addEventListener("keydown", (event) => {
          if (event.target !== row) return;
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); pick(); }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const rows = Array.from(body.querySelectorAll("tr.sample-row"));
            const next = rows[rows.indexOf(row) + (event.key === "ArrowDown" ? 1 : -1)];
            if (next) { next.focus(); next.click(); }
          }
        });
        body.append(row);
      }
    }
  }

  // ------------------------------------------------------------- replicates

  /* Wells of one file with the same sample name and RNA type. */
  function replicateGroups() {
    const groups = [];
    for (const file of state.files) {
      const byName = new Map();
      for (const trace of file.traces) {
        const r = file.results.get(trace.column);
        const name = (trace.sample || "").trim();
        if (!isFitted(r) || r.integrity_percent === null || r.integrity_percent === undefined || !name) continue;
        const key = name.toLowerCase() + "|" + r.rna_type;
        if (!byName.has(key)) byName.set(key, []);
        byName.get(key).push({ trace, result: r });
      }
      for (const members of byName.values()) {
        if (members.length < 2) continue;
        const values = members.map((m) => m.result.integrity_percent);
        const sizes = members.map((m) => m.result.main_size_nt);
        const mean = values.reduce((a, b) => a + b, 0) / values.length;
        const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (values.length - 1));
        const range = Math.max(...values) - Math.min(...values);
        const samePeak = Math.max(...sizes) <= 1.1 * Math.min(...sizes);
        groups.push({
          file, members, name: members[0].trace.sample.trim(), type: members[0].result.rna_type,
          wells: members.map((m) => m.trace.well || m.trace.column).join(", "),
          n: values.length, mean, sd, range, samePeak,
          note: !samePeak ? "different main peaks" : range > REPLICATE_LIMIT ? "differ by " + oneDecimal.format(range) + " points" : "",
        });
      }
    }
    return groups;
  }

  function replicateOf(file, column) {
    return replicateGroups().find((g) => g.file === file && g.members.some((m) => m.trace.column === column)) || null;
  }

  function replicateTable(groups, withFile) {
    const head = ["Sample", "Wells", "n", "Mean (%)", "SD", "Range", ""];
    const numeric = new Set(["n", "Mean (%)", "SD", "Range"]);
    const table = el("table", { class: "cge-table cge-replicates" }, el("thead", {}, el("tr", {},
      ...head.map((h) => el("th", { scope: "col", class: numeric.has(h) ? "num" : null, text: h })))));
    const body = el("tbody");
    let lastFile = null;
    for (const g of groups) {
      if (withFile && g.file !== lastFile) {
        body.append(el("tr", { class: "file-row" }, el("th", { colspan: String(head.length), scope: "colgroup" }, el("span", { class: "file-name", text: g.file.name }))));
        lastFile = g.file;
      }
      body.append(el("tr", {},
        el("td", { class: "sample-name", text: g.name }), el("td", { text: g.wells }), el("td", { class: "num", text: g.n }),
        el("td", { class: "num strong", text: g.samePeak ? fmtPercent(g.mean) : "–" }),
        el("td", { class: "num", text: g.samePeak ? fmtPercent(g.sd) : "–" }),
        el("td", { class: "num", text: g.samePeak ? fmtPercent(g.range) : "–" }),
        el("td", {}, g.note ? el("span", { class: "chip st-check", title: "Check: these wells " + g.note + "." },
          el("span", { class: "chip-symbol", "aria-hidden": "true", text: "!" }), "Check") : null)));
    }
    table.append(body);
    return table;
  }

  function renderReplicates() {
    const block = $("replicate-block");
    const groups = replicateGroups();
    block.hidden = groups.length === 0;
    const holder = $("replicate-table");
    holder.textContent = "";
    if (groups.length) holder.append(replicateTable(groups, state.files.length > 1));
  }

  // ------------------------------------------------------------------- plot

  function niceStep(span, target) {
    const raw = span / target;
    const power = Math.pow(10, Math.floor(Math.log10(raw)));
    const unit = raw / power;
    return (unit < 1.5 ? 1 : unit < 3.5 ? 2 : unit < 7.5 ? 5 : 10) * power;
  }

  function sizeTicks(x, i0, i1, toPx, spacing) {
    const lo = Math.max(sizeAt(x, i0), 1e-6), hi = sizeAt(x, i1);
    const placed = [];
    const levels = [[1, 2, 5], [1.5, 3, 4, 6, 8], [1.2, 2.5, 7, 9], [1.1, 1.3, 1.4, 1.6, 1.7, 1.8, 1.9, 2.2, 2.8, 3.5, 4.5, 5.5, 6.5, 7.5]];
    for (const level of levels) {
      for (let power = Math.floor(Math.log10(lo)) - 1; power <= Math.ceil(Math.log10(hi)); power++) {
        for (const unit of level) {
          const size = unit * Math.pow(10, power);
          if (size < lo || size > hi || size < 10) continue;
          const px = toPx(indexOfSize(x, size));
          if (placed.every((t) => Math.abs(t.px - px) >= spacing)) placed.push({ size, px });
        }
      }
      if (placed.length >= 6) break;
    }
    return placed.sort((a, b) => a.px - b.px);
  }

  /* Draws one trace with its fit into an <svg>. Returns the scales, for the interaction layer.
     options: width, height (of the plot without the legend), view, zoom, title, legend (true: drawn into the
     picture, for downloads), show ({ signal, fit, prosize }). */
  function drawPlot(svg, file, trace, result, options) {
    const show = options.show || state.show;
    const fitted = isFitted(result);
    const fit = fitted && show.fit;
    const prosize = show.prosize ? prosizePeaks(file, trace) : null;
    const names = fitted ? describePeaks(file, trace.column, result) : [];
    const W = options.width;
    const margin = { left: 70, right: 16, top: options.title ? 38 : 16, bottom: 44 };
    const plotW = W - margin.left - margin.right, plotH = options.height - margin.top - margin.bottom;

    // legend inside the picture: laid out in rows under the plot
    const legend = options.legend ? legendItems(file, trace, result, show) : [];
    let row = 0, column = 0;
    for (const item of legend) {
      const width = 30 + item.text.length * 6.3;
      if (column > 0 && column + width > plotW) { row++; column = 0; }
      item.x = margin.left + column; item.row = row;
      column += width + 14;
    }
    const H = options.height + (legend.length ? (row + 1) * 20 + 6 : 0);

    svg.textContent = "";
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.setAttribute("width", W);
    svg.setAttribute("height", H);
    svg.setAttribute("font-family", FONT);
    const x = file.x, y = trace.y, n = x.length;

    let i0 = 0, i1 = n - 1;
    if (fitted && options.view === "window") {
      // the window, and the baseline points if they are not far outside it
      const [w0, w1] = result.window_points, reach = Math.round(0.3 * (w1 - w0));
      const lo = Math.min(w0, Math.max(result.baseline_points[0], w0 - reach));
      const hi = Math.max(w1, Math.min(result.baseline_points[1], w1 + reach));
      const pad = Math.max(12, Math.round(0.05 * (hi - lo)));
      i0 = Math.max(0, lo - pad);
      i1 = Math.min(n - 1, hi + pad);
    }
    let top = 0;
    if (fitted) {
      for (let i = result.window_points[0]; i <= result.window_points[1]; i++) top = Math.max(top, y[i]);
    } else {
      const start = Math.min(n - 1, Math.ceil(indexOfSize(x, 45)));
      for (let i = start; i < n; i++) top = Math.max(top, y[i]);
    }
    if (!(top > 0)) top = Math.max(1, ...y);
    top = top * 1.12 / (options.zoom || 1);
    let bottom = 0;
    for (let i = i0; i <= i1; i++) bottom = Math.min(bottom, y[i]);
    bottom = Math.max(bottom, -0.08 * top);

    const X = (i) => margin.left + (i - i0) / (i1 - i0) * plotW;
    const Xinv = (px) => i0 + (px - margin.left) / plotW * (i1 - i0);
    const Y = (v) => margin.top + plotH - (v - bottom) / (top - bottom) * plotH;

    svg.append(svgEl("rect", { x: 0, y: 0, width: W, height: H, fill: "#ffffff" }));
    if (options.title) {
      svg.append(svgEl("text", { x: margin.left, y: 22, "font-size": 14, "font-weight": 700, fill: COLOR.ink }, options.title));
    }
    const clipId = "clip-" + Math.random().toString(36).slice(2);
    const defs = svgEl("defs");
    const clip = svgEl("clipPath", { id: clipId });
    clip.append(svgEl("rect", { x: margin.left, y: margin.top, width: plotW, height: plotH }));
    defs.append(clip);
    svg.append(defs);

    // window band
    if (fit) {
      const a = clamp(X(result.window_points[0]), margin.left, margin.left + plotW);
      const b = clamp(X(result.window_points[1]), margin.left, margin.left + plotW);
      svg.append(svgEl("rect", { x: a, y: margin.top, width: Math.max(0, b - a), height: plotH, fill: COLOR.band }));
    }

    // horizontal grid and y-axis labels
    const step = niceStep(top - Math.min(bottom, 0), 5);
    for (let v = 0; v <= top; v += step) {
      const py = Y(v);
      svg.append(svgEl("line", { x1: margin.left, x2: margin.left + plotW, y1: py, y2: py, stroke: v === 0 ? COLOR.axis : COLOR.grid, "stroke-width": 1 }));
      svg.append(svgEl("text", { x: margin.left - 8, y: py + 4, "text-anchor": "end", "font-size": 11, fill: COLOR.text }, whole.format(v)));
    }
    svg.append(svgEl("text", { x: 13, y: margin.top + plotH / 2, "font-size": 11, fill: COLOR.text, "text-anchor": "middle",
      transform: "rotate(-90 13 " + (margin.top + plotH / 2) + ")" }, "Signal (RFU)"));

    // x-axis: linear in migration time, labelled in nt
    for (const tick of sizeTicks(x, i0, i1, X, 52)) {
      svg.append(svgEl("line", { x1: tick.px, x2: tick.px, y1: margin.top + plotH, y2: margin.top + plotH + 5, stroke: COLOR.axis, "stroke-width": 1 }));
      svg.append(svgEl("text", { x: tick.px, y: margin.top + plotH + 18, "text-anchor": "middle", "font-size": 11, fill: COLOR.text }, whole.format(tick.size)));
    }
    svg.append(svgEl("text", { x: margin.left + plotW / 2, y: options.height - 6, "text-anchor": "middle", "font-size": 11, fill: COLOR.text },
      file.axis === "size_bp" ? "Size (bp)" : file.axis === "time" ? "Time" : "Size (nt)"));

    const layer = svgEl("g", { "clip-path": "url(#" + clipId + ")" });
    svg.append(layer);

    // The baseline is one straight line through the two baseline points.
    // If the user moved a point, it is level outside the two points.
    let baseline = () => 0, model = () => 0;
    // each fitted peak comes from the analysis as its values at the data points
    const curveAt = (p, i) => {
      const k = i - p.curve_start, last = p.curve.length - 1;
      if (k < 0 || k > last || last < 0) return 0;
      const j = Math.min(Math.floor(k), last - 1);
      return j < 0 ? p.curve[0] : p.curve[j] + (p.curve[j + 1] - p.curve[j]) * (k - j);
    };
    if (fitted) {
      const [pl, pr] = result.baseline_points, [bl, br] = result.baseline_rfu;
      const level = result.baseline_set_by_user;
      baseline = (i) => bl + (br - bl) * ((level ? clamp(i, pl, pr) : i) - pl) / ((pr - pl) || 1);
      model = (i) => result.peaks.reduce((sum, p) => sum + curveAt(p, i), 0);
    }

    // ProSize peaks: the area between the limits in its peak table, above a line that joins the trace at the two limits
    const prosizeShown = [];
    if (prosize) {
      for (const p of prosize) {
        const centre = indexOfSize(x, p.size_nt);
        if (p.from_nt === null || p.to_nt === null) {
          // an export without peak limits: a mark at the size of the peak
          if (centre >= i0 && centre <= i1) {
            const py = Y(y[Math.round(centre)]);
            layer.append(svgEl("line", { x1: X(centre), x2: X(centre), y1: py - 4, y2: py - 16, stroke: COLOR.prosize, "stroke-width": 1.5 }));
            prosizeShown.push({ p, centre });
          }
          continue;
        }
        const a = Math.max(i0, Math.ceil(indexOfSize(x, p.from_nt))), b = Math.min(i1, Math.floor(indexOfSize(x, p.to_nt)));
        if (b - a < 1) continue;
        const ia = Math.round(indexOfSize(x, p.from_nt)), ib = Math.round(indexOfSize(x, p.to_nt));
        const floor = (i) => y[ia] + (y[ib] - y[ia]) * (i - ia) / ((ib - ia) || 1);
        let upper = "";
        for (let i = a; i <= b; i++) upper += (i === a ? "M" : "L") + X(i).toFixed(2) + " " + Y(Math.max(y[i], floor(i))).toFixed(2);
        layer.append(svgEl("path", { d: upper + "L" + X(b).toFixed(2) + " " + Y(floor(b)).toFixed(2) + "L" + X(a).toFixed(2) + " " + Y(floor(a)).toFixed(2) + "Z",
          fill: COLOR.prosize, "fill-opacity": 0.13, stroke: "none" }));
        layer.append(svgEl("line", { x1: X(a), y1: Y(floor(a)), x2: X(b), y2: Y(floor(b)), stroke: COLOR.prosize, "stroke-width": 1.2, "stroke-dasharray": "2 3" }));
        for (const i of [a, b]) {
          layer.append(svgEl("line", { x1: X(i), x2: X(i), y1: Y(floor(i)) - 5, y2: Y(floor(i)) + 5, stroke: COLOR.prosize, "stroke-width": 1.2 }));
        }
        prosizeShown.push({ p, centre });
      }
    }

    if (fit) {
      // fitted peaks, as fills on the baseline, each in its own colour (the main peak on top)
      const order = result.peaks.map((p, k) => k).sort((a, b) => (result.peaks[a].main ? 1 : 0) - (result.peaks[b].main ? 1 : 0));
      for (const k of order) {
        const p = result.peaks[k];
        const a = Math.max(i0, p.curve_start), b = Math.min(i1, p.curve_start + p.curve.length - 1);
        if (b <= a) continue;
        let upper = "", lower = "";
        for (let i = a; i <= b; i++) {
          upper += (i === a ? "M" : "L") + X(i).toFixed(2) + " " + Y(baseline(i) + curveAt(p, i)).toFixed(2);
          lower = "L" + X(i).toFixed(2) + " " + Y(baseline(i)).toFixed(2) + lower;
        }
        layer.append(svgEl("path", { d: upper + lower + "Z", fill: names[k].color, "fill-opacity": 0.38, stroke: "none" }));
        layer.append(svgEl("path", { d: upper, fill: "none", stroke: names[k].color, "stroke-width": 1.2, "stroke-linejoin": "round" }));
      }

      // baseline
      const [pl, pr] = result.baseline_points;
      const corners = [i0, clamp(pl, i0, i1), clamp(pr, i0, i1), i1];
      layer.append(svgEl("polyline", { points: corners.map((i) => X(i).toFixed(2) + "," + Y(baseline(i)).toFixed(2)).join(" "),
        fill: "none", stroke: COLOR.base, "stroke-width": 1.5, "stroke-dasharray": "5 3" }));

      // sum of the fitted peaks
      const a = Math.max(i0, result.window_points[0]), b = Math.min(i1, result.window_points[1]);
      let path = "";
      for (let i = a; i <= b; i++) path += (i === a ? "M" : "L") + X(i).toFixed(2) + " " + Y(baseline(i) + model(i)).toFixed(2);
      layer.append(svgEl("path", { d: path, fill: "none", stroke: COLOR.fit, "stroke-width": 3, "stroke-linejoin": "round" }));
    }

    // measured signal
    if (show.signal) {
      let d = "";
      for (let i = i0; i <= i1; i++) d += (i === i0 ? "M" : "L") + X(i).toFixed(2) + " " + Y(y[i]).toFixed(2);
      layer.append(svgEl("path", { d, fill: "none", stroke: COLOR.trace, "stroke-width": 1.4, "stroke-linejoin": "round" }));
    }

    // direct labels: the fitted main peak and up to three other peaks; without the fit, the largest ProSize peaks
    const wanted = [];
    if (fit) {
      const ranked = result.peaks.map((p, k) => ({ p, k })).sort((a, b) => (b.p.main ? 1 : 0) - (a.p.main ? 1 : 0) || b.p.height_rfu - a.p.height_rfu).slice(0, 4);
      for (const { p, k } of ranked) {
        wanted.push({ at: p.centre_point, level: baseline(p.centre_point) + p.height_rfu, bold: p.main,
          text: names[k].named ? names[k].label : whole.format(p.size_nt) + " nt" });
      }
    } else {
      const ranked = prosizeShown.filter((q) => q.p.percent !== null).sort((a, b) => b.p.percent - a.p.percent).slice(0, 4);
      for (const { p, centre } of ranked) {
        wanted.push({ at: centre, level: y[Math.round(clamp(centre, 0, n - 1))], bold: false, text: whole.format(p.size_nt) + " nt · " + oneDecimal.format(p.percent) + " %" });
      }
    }
    const boxes = [];
    for (const label of wanted) {
      const px = X(label.at);
      if (px < margin.left + 4 || px > margin.left + plotW - 4) continue;
      const py = clamp(Y(label.level) - 7, margin.top + 12, margin.top + plotH - 4);
      const half = label.text.length * 3.3 + 4;
      if (boxes.some((b) => Math.abs(b.px - px) < b.half + half && Math.abs(b.py - py) < 14)) continue;
      boxes.push({ px, py, half });
      const anchor = px + half > margin.left + plotW ? "end" : px - half < margin.left ? "start" : "middle";
      // The white outline is a text of its own under the label: not every program that opens an SVG file
      // understands "paint-order".
      const place = { x: px, y: py, "text-anchor": anchor, "font-size": 11, "font-weight": label.bold ? 700 : 500 };
      svg.append(svgEl("text", { ...place, fill: "#ffffff", stroke: "#ffffff", "stroke-width": 3, "stroke-linejoin": "round", "aria-hidden": "true" }, label.text));
      svg.append(svgEl("text", { ...place, fill: COLOR.ink }, label.text));
    }

    svg.append(svgEl("rect", { x: margin.left, y: margin.top, width: plotW, height: plotH, fill: "none", stroke: COLOR.axis, "stroke-width": 1 }));

    // legend of a downloaded picture
    for (const item of legend) {
      const ly = options.height + 12 + item.row * 20;
      svg.append(legendKey(item, item.x, ly));
      svg.append(svgEl("text", { x: item.x + 24, y: ly + 4, "font-size": 11, fill: COLOR.text }, item.text));
    }
    return { X, Xinv, Y, i0, i1, margin, plotW, plotH, baseline, model, fitted, fit, prosize: prosizeShown };
  }

  /* The small sample of a legend item, as SVG. */
  function legendKey(item, x, y) {
    const g = svgEl("g");
    if (item.kind === "fill") {
      g.append(svgEl("rect", { x, y: y - 6, width: 16, height: 12, rx: 2, fill: item.color, "fill-opacity": 0.38, stroke: item.color, "stroke-width": 1.2 }));
    } else if (item.kind === "band") {
      g.append(svgEl("rect", { x, y: y - 6, width: 16, height: 12, rx: 2, fill: item.color, stroke: COLOR.bandEdge, "stroke-width": 1 }));
    } else if (item.kind === "prosize") {
      g.append(svgEl("rect", { x, y: y - 6, width: 16, height: 12, fill: item.color, "fill-opacity": 0.13 }));
      g.append(svgEl("line", { x1: x, x2: x + 16, y1: y + 6, y2: y + 6, stroke: item.color, "stroke-width": 1.2, "stroke-dasharray": "2 3" }));
    } else {
      g.append(svgEl("line", { x1: x, x2: x + 16, y1: y, y2: y, stroke: item.color, "stroke-width": item.kind === "thick" ? 3 : 1.5,
        "stroke-dasharray": item.kind === "dash" ? "5 3" : "none" }));
    }
    return g;
  }

  /* Handles, crosshair and tooltip of the plot on screen. */
  function addInteraction(svg, file, trace, result, scale) {
    const { X, Xinv, Y, margin, plotW, plotH } = scale;
    const tooltip = $("tooltip");
    const crosshair = svgEl("line", { y1: margin.top, y2: margin.top + plotH, stroke: COLOR.text, "stroke-width": 1, visibility: "hidden" });
    const dot = svgEl("circle", { r: 4, fill: COLOR.trace, stroke: "#ffffff", "stroke-width": 2, visibility: "hidden" });
    const surface = svgEl("rect", { x: margin.left, y: margin.top, width: plotW, height: plotH, fill: "transparent" });
    svg.append(crosshair, dot, surface);

    const pointerIndex = (event) => {
      const box = svg.getBoundingClientRect();
      const px = (event.clientX - box.left) * (svg.viewBox.baseVal.width / box.width);
      return clamp(Xinv(px), scale.i0, scale.i1);
    };
    const hideHover = () => {
      crosshair.setAttribute("visibility", "hidden");
      dot.setAttribute("visibility", "hidden");
      tooltip.hidden = true;
    };
    surface.addEventListener("pointermove", (event) => {
      const i = Math.round(pointerIndex(event));
      crosshair.setAttribute("x1", X(i));
      crosshair.setAttribute("x2", X(i));
      crosshair.setAttribute("visibility", "visible");
      dot.setAttribute("cx", X(i));
      dot.setAttribute("cy", clamp(Y(trace.y[i]), margin.top, margin.top + plotH));
      dot.setAttribute("visibility", "visible");
      tooltip.textContent = "";
      tooltip.append(el("strong", { text: whole.format(sizeAt(file.x, i)) + " nt" }));
      tooltip.append(el("div", {}, el("span", { class: "key key-line key-trace" }), el("b", { text: whole.format(trace.y[i]) + " RFU" }), " signal"));
      if (scale.fit && i >= result.window_points[0] && i <= result.window_points[1]) {
        tooltip.append(el("div", {}, el("span", { class: "key key-line key-fit" }), el("b", { text: whole.format(scale.baseline(i) + scale.model(i)) + " RFU" }), " fitted peaks"));
      }
      const size = sizeAt(file.x, i);
      const inside = scale.prosize.find((q) => q.p.from_nt !== null && size >= q.p.from_nt && size <= q.p.to_nt);
      if (inside) {
        tooltip.append(el("div", {}, el("span", { class: "key key-prosize" }), "ProSize peak at ", el("b", { text: whole.format(inside.p.size_nt) + " nt" }),
          inside.p.percent === null ? "" : ": " + oneDecimal.format(inside.p.percent) + " %"));
      }
      tooltip.hidden = false;
      const wrap = $("plot-wrap").getBoundingClientRect();
      const left = event.clientX - wrap.left, topPx = event.clientY - wrap.top;
      const flip = left > wrap.width - 190;
      tooltip.style.left = (flip ? left - tooltip.offsetWidth - 14 : left + 14) + "px";
      tooltip.style.top = Math.max(4, topPx - 10) + "px";
    });
    surface.addEventListener("pointerleave", hideHover);
    if (!scale.fit) return;      // the handles belong to the peak fitting

    surface.addEventListener("dblclick", (event) => {
      const size = sizeAt(file.x, pointerIndex(event));
      setOverride(file, trace.column, { main_size_nt: size, window_lower_nt: null, window_upper_nt: null, baseline_left_nt: null, baseline_right_nt: null });
    });

    const dragHandle = (node, onMove, onDrop) => {
      node.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        try { node.setPointerCapture(event.pointerId); } catch (error) { /* the drag still works while the pointer stays on the handle */ }
        hideHover();
        const move = (e) => onMove(pointerIndex(e));
        const up = (e) => {
          node.removeEventListener("pointermove", move);
          node.removeEventListener("pointerup", up);
          node.removeEventListener("pointercancel", up);
          onDrop(pointerIndex(e));
        };
        node.addEventListener("pointermove", move);
        node.addEventListener("pointerup", up);
        node.addEventListener("pointercancel", up);
      });
    };

    const mainPoint = result.peaks.find((p) => p.main).centre_point;
    const edge = (which) => {
      const start = result.window_points[which];
      const group = svgEl("g", { class: "handle handle-edge" });
      const line = svgEl("line", { y1: margin.top, y2: margin.top + plotH, stroke: COLOR.bandEdge, "stroke-width": 2 });
      const grip = svgEl("rect", { y: margin.top + plotH / 2 - 16, width: 10, height: 32, rx: 5, fill: COLOR.bandEdge, stroke: "#ffffff", "stroke-width": 2 });
      const hit = svgEl("rect", { y: margin.top, width: 22, height: plotH, fill: "transparent" });
      const title = svgEl("title", {}, which === 0 ? "Start of the analysis window: drag to move" : "End of the analysis window: drag to move");
      group.append(title, line, grip, hit);
      const place = (i) => {
        const px = clamp(X(i), margin.left, margin.left + plotW);
        line.setAttribute("x1", px); line.setAttribute("x2", px);
        grip.setAttribute("x", px - 5); hit.setAttribute("x", px - 11);
      };
      const limit = (i) => (which === 0 ? Math.min(i, mainPoint - 4) : Math.max(i, mainPoint + 4));
      place(start);
      dragHandle(hit, (i) => place(limit(i)), (i) => {
        const size = sizeAt(file.x, limit(i));
        setOverride(file, trace.column, which === 0 ? { window_lower_nt: size } : { window_upper_nt: size });
      });
      svg.append(group);
    };
    edge(0);
    edge(1);

    const anchor = (which) => {
      const start = result.baseline_points[which];
      if (start < scale.i0 || start > scale.i1) return;     // outside this view: shown in "Whole trace"
      const group = svgEl("g", { class: "handle handle-anchor" });
      const circle = svgEl("circle", { r: 6, fill: "#ffffff", stroke: COLOR.base, "stroke-width": 2.5 });
      const hit = svgEl("circle", { r: 14, fill: "transparent" });
      group.append(svgEl("title", {}, "Baseline point: drag along the trace to move"), circle, hit);
      const place = (i) => {
        const index = clamp(Math.round(i), scale.i0, scale.i1);
        const level = index === start ? result.baseline_rfu[which] : smoothAt(trace.y, index);
        const px = X(index), py = clamp(Y(level), margin.top, margin.top + plotH);
        circle.setAttribute("cx", px); circle.setAttribute("cy", py);
        hit.setAttribute("cx", px); hit.setAttribute("cy", py);
      };
      place(start);
      dragHandle(hit, place, (i) => {
        const size = sizeAt(file.x, clamp(Math.round(i), scale.i0, scale.i1));
        setOverride(file, trace.column, which === 0 ? { baseline_left_nt: size } : { baseline_right_nt: size });
      });
      svg.append(group);
    };
    anchor(0);
    anchor(1);
  }

  function smoothAt(y, index) {
    let sum = 0, count = 0;
    for (let i = Math.max(0, index - 5); i <= Math.min(y.length - 1, index + 5); i++) { sum += y[i]; count++; }
    return sum / count;
  }

  // ----------------------------------------------------------------- detail

  function renderDetail() {
    const now = current();
    const svg = $("plot");
    const show = (id, visible) => { $(id).hidden = !visible; };
    if (!now) {
      $("detail-title").textContent = "Select a sample";
      $("detail-sub").textContent = "";
      $("detail-flags").textContent = "";
      svg.textContent = "";
      for (const id of ["detail-figure", "plot-tools", "legend", "plot-hint", "peak-block", "prosize-block"]) show(id, false);
      return;
    }
    const { file, trace, result } = now;
    const fitted = isFitted(result);
    $("detail-title").textContent = (trace.well ? trace.well + " · " : "") + (trace.sample || trace.column);
    const flags = $("detail-flags");
    flags.textContent = "";
    if (fitted) {
      const o = overrideOf(file.id, trace.column);
      const chosen = (o && o.rna_type) || state.settings.rna_type !== "auto";
      $("detail-sub").textContent = result.rna_type + " · main peak at " + fmtSize(result.main_size_nt) + " nt · " +
        (chosen ? "RNA type set by you" : "RNA type guessed: " + result.type_reason);
      $("detail-value").textContent = result.integrity_percent === null ? "–" : fmtPercent(result.integrity_percent) + " %";
      $("detail-value-label").textContent = state.settings.definition === "prosize" ? "integrity (ProSize peak table)"
        : result.rna_type === "circRNA" ? "main peak (share of total)" : "integrity";
      for (const flag of result.flags) {
        flags.append(el("p", { class: "flag" }, el("span", { class: "chip-symbol", "aria-hidden": "true", text: "!" }), "Check: " + flag + "."));
      }
      if (!chosen && !result.type_confident) {
        flags.append(el("p", { class: "flag flag-info" }, el("span", { class: "chip-symbol", "aria-hidden": "true", text: "?" }),
          "RNA type: " + result.type_reason + ". Set the type in the table if the guess is wrong."));
      }
      const group = replicateOf(file, trace.column);
      if (group) {
        flags.append(el("p", { class: "flag " + (group.note ? "" : "flag-info") }, el("span", { class: "chip-symbol", "aria-hidden": "true", text: group.note ? "!" : "=" }),
          (group.note ? "Check: the " : "The ") + group.n + " wells named \u201c" + group.name + "\u201d (" + group.wells + ") " +
          (group.samePeak ? "read " + fmtPercent(group.mean) + " % on average (SD " + fmtPercent(group.sd) + ", range " + fmtPercent(group.range) + " points)." : "have different main peaks.")));
      }
    } else {
      $("detail-sub").textContent = result ? result.message : "";
    }
    show("detail-figure", fitted);
    show("plot-tools", true);
    show("plot-hint", fitted && state.show.fit);
    show("peak-block", fitted);
    $("reset-sample").hidden = !overrideOf(file.id, trace.column) && !hasNames(file, trace.column);
    const table = prosizePeaks(file, trace);
    for (const box of document.querySelectorAll("[data-show]")) {
      const key = box.dataset.show;
      box.checked = state.show[key] && (key !== "prosize" || !!table) && (key !== "fit" || fitted);
      box.disabled = (key === "prosize" && !table) || (key === "fit" && !fitted);
      box.parentElement.classList.toggle("off", box.disabled);
      if (key === "prosize") box.parentElement.title = table ? "" : "Add the ProSize peak table of this run (the file that ends in \u201cPeak Table.csv\u201d) to show the peaks that ProSize found.";
    }
    for (const button of document.querySelectorAll("[data-view]")) {
      button.classList.toggle("on", button.dataset.view === state.view);
      button.disabled = !fitted;
    }
    for (const button of document.querySelectorAll("[data-zoom]")) button.classList.toggle("on", Number(button.dataset.zoom) === state.zoom);

    const width = Math.max(420, Math.floor($("plot-wrap").clientWidth));
    const scale = drawPlot(svg, file, trace, result, { width, height: 380, view: state.view, zoom: state.zoom });
    $("tooltip").hidden = true;
    addInteraction(svg, file, trace, result, scale);
    svg.setAttribute("aria-label", "Electropherogram of " + (trace.sample || trace.column) +
      (fitted ? ". Integrity " + fmtPercent(result.integrity_percent) + " %." : "."));

    // legend: the same names and colours as in the plot
    const legend = $("legend");
    legend.textContent = "";
    const items = legendItems(file, trace, result, state.show);
    for (const item of items) legend.append(el("li", {}, keyIcon(item), item.text));
    show("legend", items.length > 0);

    const rows = $("peak-rows");
    rows.textContent = "";
    if (fitted) {
      const names = describePeaks(file, trace.column, result);
      result.peaks.forEach((p, k) => {
        const name = el("input", { type: "text", class: "peak-name", value: names[k].label, list: "peak-name-options", maxlength: "40",
          "aria-label": "Name of the peak at " + fmtSize(p.size_nt) + " nt", title: "Type a name for this peak. Empty = the standard name." });
        name.addEventListener("change", () => setPeakName(file, trace.column, p, names[k].standard, name.value));
        name.addEventListener("keydown", (event) => { if (event.key === "Enter") name.blur(); });
        rows.append(el("tr", { class: p.main ? "peak-main" : "" },
          el("td", { class: "peak-name-cell" }, keyIcon({ kind: "fill", color: names[k].color }), name),
          el("td", { class: "num", text: fmtSize(p.size_nt) }),
          el("td", { class: "num", text: fmtSize(p.height_rfu) }),
          el("td", { class: "num", text: fmtSize(p.fwhm_nt) }),
          el("td", { class: "num strong", text: fmtPercent(p.percent_of_total) }),
          el("td", {}, p.main ? null : el("button", {
            type: "button", class: "link-button", text: "Make main",
            onclick: () => setOverride(file, trace.column, { main_size_nt: p.size_nt, window_lower_nt: null, window_upper_nt: null, baseline_left_nt: null, baseline_right_nt: null }),
          }))));
      });
      rows.append(el("tr", { class: "peak-rest" },
        el("td", { text: "Not fitted (fragments, smear)" }), el("td", {}), el("td", {}), el("td", {}),
        el("td", { class: "num", text: fmtPercent(result.unassigned_percent) }), el("td", {})));
    }

    // the peaks that ProSize found, if its peak table was added
    show("prosize-block", !!table && state.show.prosize);
    const prosizeRows = $("prosize-rows");
    prosizeRows.textContent = "";
    for (const p of table || []) {
      prosizeRows.append(el("tr", {},
        el("td", { class: "num", text: fmtSize(p.size_nt) }),
        el("td", { class: "num", text: p.from_nt === null ? "–" : fmtSize(p.from_nt) + " to " + fmtSize(p.to_nt) }),
        el("td", { class: "num", text: fmtSize(p.rfu) }),
        el("td", { class: "num strong", text: fmtPercent(p.percent) })));
    }
    const summary = prosizeSummary(file, trace, result);
    $("prosize-summary").textContent = summary
      ? "In ProSize's peak table the main peak has " + fmtPercent(summary.main) + " %, the shorter peaks " + fmtPercent(summary.shorter) + " % and the longer peaks " +
        fmtPercent(summary.longer) + " %. All but the shorter peaks: " + fmtPercent(100 - summary.shorter) + " %."
      : "";
  }

  /* The small sample of a legend item, for the page. */
  function keyIcon(item) {
    const svg = svgEl("svg", { viewBox: "0 0 18 14", width: 18, height: 14, class: "key-icon", "aria-hidden": "true" });
    svg.append(legendKey(item, 1, 7));
    return svg;
  }

  function render() {
    const any = state.files.length > 0;
    $("workspace").hidden = !any;
    $("drop-zone").classList.toggle("compact", any);
    document.querySelector(".cge-drop-title").textContent = any ? "Drop more files here" : "Drop ProSize electropherogram files here";
    renderTable();
    renderReplicates();
    renderDetail();
  }

  // ---------------------------------------------------------------- exports

  function download(name, blob) {
    const url = URL.createObjectURL(blob);
    const link = el("a", { href: url, download: name });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  function csvCell(value) {
    if (value === null || value === undefined) return "";
    const text = String(value);
    return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }

  const rounded = (v, digits) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? "" : Number(Number(v).toFixed(digits)));

  /* One row for each sample: the table of the CSV file and the first sheet of the Excel file. */
  function resultRows() {
    const header = ["file", "well", "sample", "rna_type", "rna_type_from", "main_peak_nt", "integrity_percent", "integrity_definition", "other_peaks_percent",
      "not_fitted_percent", "main_peak_height_rfu", "main_peak_fwhm_nt", "number_of_peaks", "peaks",
      "window_from_nt", "window_to_nt", "baseline_left_nt", "baseline_right_nt", "baseline_left_rfu", "baseline_right_rfu",
      "fit_r2", "baseline_check_percent", "background_plus_minus_points", "status", "notes", "replicate_wells", "replicate_mean_percent", "replicate_sd_percent",
      "prosize_main_peak_percent", "prosize_shorter_peaks_percent", "prosize_longer_peaks_percent",
      "method", "changed_by_user", "tool_version"];
    const rows = [header];
    const method = changedSettings().length ? "custom settings" : "standard";
    const groups = replicateGroups();
    for (const file of state.files) {
      for (const trace of file.traces) {
        const r = file.results.get(trace.column) || {};
        const o = overrideOf(file.id, trace.column);
        const fitted = isFitted(r);
        const names = fitted ? describePeaks(file, trace.column, r) : [];
        const group = groups.find((g) => g.file === file && g.members.some((m) => m.trace.column === trace.column));
        const from = !fitted ? "" : (o && o.rna_type) ? "set for this sample" : state.settings.rna_type !== "auto" ? "set for all samples" : "guessed";
        const prosize = prosizeSummary(file, trace, r);
        rows.push([
          file.name, trace.well, trace.sample, fitted ? r.rna_type : "", from,
          fitted ? rounded(r.main_size_nt, 0) : "", fitted ? rounded(r.integrity_percent, 2) : "", fitted ? DEFINITIONS[state.settings.definition] : "",
          fitted ? rounded(r.other_peaks_percent, 2) : "", fitted ? rounded(r.unassigned_percent, 2) : "",
          fitted ? rounded(r.main_height_rfu, 1) : "", fitted ? rounded(r.main_fwhm_nt, 1) : "",
          fitted ? r.peaks.length : "",
          fitted ? r.peaks.map((p, k) => names[k].label + " (" + rounded(p.size_nt, 0) + " nt): " + Number(p.percent_of_total).toFixed(1) + " %").join("; ") : "",
          fitted ? rounded(r.window_nt[0], 0) : "", fitted ? rounded(r.window_nt[1], 0) : "",
          fitted ? rounded(r.baseline_nt[0], 0) : "", fitted ? rounded(r.baseline_nt[1], 0) : "",
          fitted ? rounded(r.baseline_rfu[0], 2) : "", fitted ? rounded(r.baseline_rfu[1], 2) : "",
          fitted ? rounded(r.fit_r2, 3) : "", fitted ? rounded(r.baseline_doubt_percent, 1) : "", fitted ? rounded(r.background_points, 1) : "",
          (STATUS[r.status] || STATUS.skipped).label,
          fitted ? r.flags.join("; ") : (r.message || ""),
          group ? group.wells : "", group && group.samePeak ? rounded(group.mean, 2) : "", group && group.samePeak ? rounded(group.sd, 2) : "",
          prosize ? rounded(prosize.main, 1) : "", prosize ? rounded(prosize.shorter, 1) : "", prosize ? rounded(prosize.longer, 1) : "",
          fitted ? method : "", o ? Object.keys(o).join("; ") : "",
          state.info.version,
        ]);
      }
    }
    return rows;
  }

  function resultsCsv() {
    const rows = resultRows();
    rows[0].push("settings");
    const settings = JSON.stringify(state.settings);
    return "﻿" + rows.map((row, i) => (i ? row.concat([settings]) : row).map(csvCell).join(",")).join("\r\n") + "\r\n";
  }

  /* The Excel file: results, peaks (with their names and colours), ProSize peaks, replicates, method. */
  function resultsWorkbook() {
    const bold = (row) => row.map((v) => ({ v, s: 1 }));
    const sheets = [];
    const results = resultRows();
    sheets.push({ name: "Results", rows: [bold(results[0])].concat(results.slice(1)), widths: { 0: 38, 2: 26, 4: 16, 12: 60, 22: 50 } });

    const peaks = [bold(["file", "well", "sample", "rna_type", "peak_name", "colour", "kind", "size_nt", "height_rfu", "width_fwhm_nt", "share_of_total_percent"])];
    const prosize = [bold(["file", "well", "sample", "size_nt", "from_nt", "to_nt", "rfu", "percent_relative_concentration"])];
    for (const file of state.files) {
      for (const trace of file.traces) {
        const r = file.results.get(trace.column);
        if (isFitted(r)) {
          const names = describePeaks(file, trace.column, r);
          r.peaks.forEach((p, k) => peaks.push([file.name, trace.well, trace.sample, r.rna_type, names[k].label,
            { v: names[k].color, s: 2 + PEAK_COLORS.indexOf(names[k].color) }, p.main ? "main peak" : p.shoulder ? "shoulder" : "other peak",
            rounded(p.size_nt, 0), rounded(p.height_rfu, 1), rounded(p.fwhm_nt, 1), rounded(p.percent_of_total, 2)]));
          peaks.push([file.name, trace.well, trace.sample, r.rna_type, "Not fitted (fragments, smear)", "", "not fitted", "", "", "", rounded(r.unassigned_percent, 2)]);
        }
        for (const p of prosizePeaks(file, trace) || []) {
          prosize.push([file.name, trace.well, trace.sample, rounded(p.size_nt, 0), rounded(p.from_nt, 0), rounded(p.to_nt, 0), rounded(p.rfu, 0), rounded(p.percent, 1)]);
        }
      }
    }
    sheets.push({ name: "Peaks", rows: peaks, widths: { 0: 38, 2: 26, 4: 28, 6: 12 } });
    if (prosize.length > 1) sheets.push({ name: "ProSize peaks", rows: prosize, widths: { 0: 38, 2: 26 } });

    const groups = replicateGroups();
    if (groups.length) {
      sheets.push({ name: "Same sample name", widths: { 0: 38, 1: 26, 8: 28 },
        rows: [bold(["file", "sample", "rna_type", "wells", "n", "mean_percent", "sd_percent", "range_percent", "note"])].concat(groups.map((g) =>
          [g.file.name, g.name, g.type, g.wells, g.n, g.samePeak ? rounded(g.mean, 2) : "", g.samePeak ? rounded(g.sd, 2) : "", g.samePeak ? rounded(g.range, 2) : "", g.note])) });
    }
    sheets.push({ name: "Method", widths: { 0: 22, 1: 110 }, rows: [
      [{ v: "Tool", s: 1 }, "CGE integrity, rnamint.com/cge"],
      [{ v: "Version", s: 1 }, state.info.version],
      [{ v: "Date", s: 1 }, stamp().replace("h", ":")],
      [{ v: "Method", s: 1 }, changedSettings().length ? "Custom settings (not the standard method)" : "Standard method"],
      [{ v: "Settings", s: 1 }, settingsSummary()],
      [{ v: "Settings (exact)", s: 1 }, JSON.stringify(state.settings)],
    ] });
    return makeXlsx(sheets);
  }

  // A small writer for Excel files (.xlsx): a zip archive of XML parts, stored without compression.

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function zipStore(files) {
    const encoder = new TextEncoder();
    const parts = [], central = [];
    let offset = 0;
    const now = new Date();
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    for (const file of files) {
      const name = encoder.encode(file.name), data = encoder.encode(file.text), crc = crc32(data);
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true); local.setUint16(8, 0, true);
      local.setUint16(10, time, true); local.setUint16(12, date, true); local.setUint32(14, crc, true);
      local.setUint32(18, data.length, true); local.setUint32(22, data.length, true); local.setUint16(26, name.length, true); local.setUint16(28, 0, true);
      parts.push(new Uint8Array(local.buffer), name, data);
      const entry = new DataView(new ArrayBuffer(46));
      entry.setUint32(0, 0x02014b50, true); entry.setUint16(4, 20, true); entry.setUint16(6, 20, true); entry.setUint16(8, 0x0800, true); entry.setUint16(10, 0, true);
      entry.setUint16(12, time, true); entry.setUint16(14, date, true); entry.setUint32(16, crc, true);
      entry.setUint32(20, data.length, true); entry.setUint32(24, data.length, true); entry.setUint16(28, name.length, true);
      entry.setUint32(42, offset, true);
      central.push(new Uint8Array(entry.buffer), name);
      offset += 30 + name.length + data.length;
    }
    const centralSize = central.reduce((sum, part) => sum + part.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, centralSize, true); end.setUint32(16, offset, true);
    return new Blob(parts.concat(central, [new Uint8Array(end.buffer)]), { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  }

  function makeXlsx(sheets) {
    const xml = (text) => String(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const letters = (index) => { let name = ""; for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name; return name; };
    const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
    const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const files = [];
    sheets.forEach((sheet, index) => {
      let body = "";
      sheet.rows.forEach((row, r) => {
        body += '<row r="' + (r + 1) + '">';
        row.forEach((cell, c) => {
          const value = cell !== null && typeof cell === "object" ? cell.v : cell;
          const style = cell !== null && typeof cell === "object" && cell.s ? ' s="' + cell.s + '"' : "";
          if (value === "" || value === null || value === undefined) return;
          const at = letters(c) + (r + 1);
          if (typeof value === "number" && Number.isFinite(value)) body += '<c r="' + at + '"' + style + "><v>" + value + "</v></c>";
          else body += '<c r="' + at + '"' + style + ' t="inlineStr"><is><t xml:space="preserve">' + xml(value) + "</t></is></c>";
        });
        body += "</row>";
      });
      const count = Math.max(...sheet.rows.map((row) => row.length));
      let cols = "";
      for (let c = 0; c < count; c++) cols += '<col min="' + (c + 1) + '" max="' + (c + 1) + '" width="' + ((sheet.widths || {})[c] || 14) + '" customWidth="1"/>';
      files.push({ name: "xl/worksheets/sheet" + (index + 1) + ".xml", text: head + '<worksheet xmlns="' + main + '"><sheetViews><sheetView workbookViewId="0"' +
        (index === 0 ? ' tabSelected="1"' : "") + ">" + (sheet.name === "Method" ? "" : '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>') +
        "</sheetView></sheetViews><cols>" + cols + "</cols><sheetData>" + body + "</sheetData></worksheet>" });
    });
    const fills = PEAK_COLORS.map((c) => '<fill><patternFill patternType="solid"><fgColor rgb="FF' + c.slice(1).toUpperCase() + '"/><bgColor indexed="64"/></patternFill></fill>').join("");
    const fillStyles = PEAK_COLORS.map((c, k) => '<xf numFmtId="0" fontId="0" fillId="' + (k + 2) + '" borderId="0" xfId="0" applyFill="1"/>').join("");
    files.push({ name: "xl/styles.xml", text: head + '<styleSheet xmlns="' + main + '">' +
      '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
      '<fills count="' + (PEAK_COLORS.length + 2) + '"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' + fills + "</fills>" +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="' + (PEAK_COLORS.length + 2) + '"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' + fillStyles + "</cellXfs>" +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>' });
    files.push({ name: "xl/workbook.xml", text: head + '<workbook xmlns="' + main + '" xmlns:r="' + rel + '"><bookViews><workbookView/></bookViews><sheets>' +
      sheets.map((sheet, i) => '<sheet name="' + xml(sheet.name.replace(/[\[\]:*?\/\\]/g, " ").slice(0, 31)) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join("") + "</sheets></workbook>" });
    files.push({ name: "xl/_rels/workbook.xml.rels", text: head + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      sheets.map((sheet, i) => '<Relationship Id="rId' + (i + 1) + '" Type="' + rel + '/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join("") +
      '<Relationship Id="rId' + (sheets.length + 1) + '" Type="' + rel + '/styles" Target="styles.xml"/></Relationships>' });
    files.push({ name: "_rels/.rels", text: head + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="' + rel + '/officeDocument" Target="xl/workbook.xml"/></Relationships>' });
    files.unshift({ name: "[Content_Types].xml", text: head + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      sheets.map((sheet, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join("") +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>' });
    return zipStore(files);
  }

  function downloadResults() {
    const name = "CGE integrity results " + stamp();
    if (state.downloads.results === "csv") download(name + ".csv", new Blob([resultsCsv()], { type: "text/csv" }));
    else download(name + ".xlsx", resultsWorkbook());
  }

  function settingsSummary() {
    const s = state.settings;
    return [
      s.rna_type === "auto" ? "RNA type guessed for each sample" : "RNA type " + s.rna_type + " for all samples",
      "window from " + (s.window_lower ? s.window_lower + " × main-peak size" : "the lower marker") +
        " to " + (s.window_upper ? s.window_upper + " × main-peak size" : "1.175 × main-peak size (3 × for circRNA)"),
      s.fit_neighbours ? "other peaks and shoulders fitted" : "main peak fitted only",
      "peaks from " + s.peak_prominence + " % of the main peak",
      "width fitted above " + s.fit_level + " % of the peak height",
      s.peak_tail ? "peaks with the tail of a single RNA species" : "Gaussian peaks without a tail",
      "integrity: " + DEFINITIONS[s.definition],
      s.min_size_nt ? "sizes below " + s.min_size_nt + " nt ignored" : null,
      "no peak below " + s.min_peak_rfu + " RFU",
    ].filter(Boolean).join("; ") + ".";
  }

  function stamp() {
    const d = new Date();
    const two = (v) => String(v).padStart(2, "0");
    return d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate()) + " " + two(d.getHours()) + "h" + two(d.getMinutes());
  }

  function plotTitle(trace, result) {
    const name = (trace.well ? trace.well + " · " : "") + (trace.sample || trace.column);
    return isFitted(result) ? name + " — " + result.rna_type + ", " + fmtPercent(result.integrity_percent) + " %" : name;
  }

  /* LZW compression as TIFF files use it: codes of 9 to 12 bits, written from the highest bit, the width growing
     one code early. `table` (4096 × 256 entries) must be all zero and is left all zero. Returns the bytes written. */
  function lzwEncode(source, length, out, table, used) {
    let bits = 0, count = 0, at = 0, width = 9, next = 258, usedCount = 0;
    const put = (code) => {
      bits = ((bits & ((1 << count) - 1)) << width) | code;
      count += width;
      while (count >= 8) { count -= 8; out[at++] = (bits >>> count) & 255; }
    };
    const clear = () => { for (let k = 0; k < usedCount; k++) table[used[k]] = 0; usedCount = 0; next = 258; width = 9; };
    put(256);
    let prefix = source[0];
    for (let i = 1; i <= length; i++) {          // the pass with i === length writes the last code
      let key = 0;
      if (i < length) {
        key = (prefix << 8) | source[i];
        const found = table[key];
        if (found) { prefix = found; continue; }
      }
      put(prefix);
      if (i < length) { table[key] = next; used[usedCount++] = key; prefix = source[i]; }
      next++;
      if (next === 4094) { put(256); clear(); }
      else if (next >= (1 << width)) width++;
    }
    put(257);
    if (count > 0) out[at++] = (bits << (8 - count)) & 255;
    clear();
    return at;
  }

  /* A TIFF picture (RGB, LZW-compressed in strips) from the pixels of a canvas, with its resolution. */
  function makeTiff(image, dpi) {
    const { width, height, data } = image;
    const rowsPerStrip = Math.max(1, Math.min(height, Math.floor(262144 / (width * 3))));
    const stripCount = Math.ceil(height / rowsPerStrip);
    const table = new Uint16Array(4096 * 256), used = new Int32Array(4096);
    const rgb = new Uint8Array(rowsPerStrip * width * 3), packed = new Uint8Array(Math.ceil(rgb.length * 1.51) + 16);
    const strips = [];
    for (let s = 0; s < stripCount; s++) {
      const to = Math.min(height, (s + 1) * rowsPerStrip) * width * 4;
      let n = 0;
      for (let i = s * rowsPerStrip * width * 4; i < to; i += 4) { rgb[n++] = data[i]; rgb[n++] = data[i + 1]; rgb[n++] = data[i + 2]; }
      strips.push(packed.slice(0, lzwEncode(rgb, n, packed, table, used)));
    }
    const entries = [
      [256, 4, 1, width], [257, 4, 1, height], [258, 3, 3, 0], [259, 3, 1, 5], [262, 3, 1, 2], [273, 4, stripCount, 0],
      [277, 3, 1, 3], [278, 4, 1, rowsPerStrip], [279, 4, stripCount, 0], [282, 5, 1, 0], [283, 5, 1, 0], [296, 3, 1, 2],
    ];
    const bitsAt = 8 + 2 + entries.length * 12 + 4, resolutionAt = bitsAt + 8, offsetsAt = resolutionAt + 16;
    const countsAt = offsetsAt + 4 * stripCount, pixelsAt = countsAt + 4 * stripCount;
    const view = new DataView(new ArrayBuffer(pixelsAt));
    view.setUint16(0, 0x4949, true); view.setUint16(2, 42, true); view.setUint32(4, 8, true);
    view.setUint16(8, entries.length, true);
    entries.forEach(([tag, type, count, value], k) => {
      const at = 10 + k * 12;
      view.setUint16(at, tag, true); view.setUint16(at + 2, type, true); view.setUint32(at + 4, count, true);
      if (tag === 258) view.setUint32(at + 8, bitsAt, true);
      else if (tag === 273) view.setUint32(at + 8, stripCount === 1 ? pixelsAt : offsetsAt, true);   // one value is written in place
      else if (tag === 279) view.setUint32(at + 8, stripCount === 1 ? strips[0].length : countsAt, true);
      else if (tag === 282) view.setUint32(at + 8, resolutionAt, true);
      else if (tag === 283) view.setUint32(at + 8, resolutionAt + 8, true);
      else if (type === 3) view.setUint16(at + 8, value, true);
      else view.setUint32(at + 8, value, true);
    });
    for (let k = 0; k < 3; k++) view.setUint16(bitsAt + 2 * k, 8, true);
    for (const at of [resolutionAt, resolutionAt + 8]) { view.setUint32(at, dpi, true); view.setUint32(at + 4, 1, true); }
    const parts = [view.buffer];
    let offset = pixelsAt;
    strips.forEach((strip, k) => {
      view.setUint32(offsetsAt + 4 * k, offset, true); view.setUint32(countsAt + 4 * k, strip.length, true);
      parts.push(strip);
      offset += strip.length;
      if (offset % 2) { parts.push(new Uint8Array(1)); offset++; }     // every strip starts at an even address
    });
    return new Blob(parts, { type: "image/tiff" });
  }

  /* The resolution written into a PNG picture: a pHYs block after the header (browsers leave it out). */
  function pngWithDpi(bytes, dpi) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 45 || view.getUint32(0) !== 0x89504e47 || view.getUint32(8) !== 13) return new Blob([bytes], { type: "image/png" });
    let cutFrom = 33, cutTo = 33;
    for (let at = 33; at + 12 <= bytes.length;) {         // a pHYs block that the browser wrote is replaced
      const length = view.getUint32(at), type = view.getUint32(at + 4);
      if (type === 0x70485973) { cutFrom = at; cutTo = at + 12 + length; }
      if (type === 0x49444154 || type === 0x70485973) break;
      at += 12 + length;
    }
    const block = new Uint8Array(21), blockView = new DataView(block.buffer);
    const perMetre = Math.round(dpi / 0.0254);
    blockView.setUint32(0, 9); blockView.setUint32(4, 0x70485973); blockView.setUint32(8, perMetre); blockView.setUint32(12, perMetre); block[16] = 1;
    blockView.setUint32(17, crc32(block.subarray(4, 17)));
    return new Blob([bytes.subarray(0, 33), block, bytes.subarray(33, cutFrom), bytes.subarray(cutTo)], { type: "image/png" });
  }

  /* The resolution written into a JPEG picture: in its JFIF header, which is added if the browser left it out. */
  function jpegWithDpi(bytes, dpi) {
    const density = [1, dpi >> 8, dpi & 255, dpi >> 8, dpi & 255];
    if (bytes[2] === 0xff && bytes[3] === 0xe0 && bytes[6] === 0x4a && bytes[7] === 0x46 && bytes[8] === 0x49 && bytes[9] === 0x46) {
      bytes.set(density, 13);
      return new Blob([bytes], { type: "image/jpeg" });
    }
    const header = new Uint8Array([0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, ...density, 0, 0]);
    return new Blob([bytes.subarray(0, 2), header, bytes.subarray(2)], { type: "image/jpeg" });
  }

  /* The plot as it is shown, with its title and legend, as a PNG, JPEG or TIFF picture or as an SVG drawing. The picture
     is 169 mm wide at every resolution: the resolution sets the number of pixels (1333 across at 200 dpi, 8000 at
     1200 dpi) and is written into the file. An SVG file has no pixels; it carries the same size in millimetres. */
  function downloadPlot() {
    const now = current();
    if (!now) return;
    const { image: format, dpi } = state.downloads;
    const name = ((now.trace.well ? now.trace.well + " " : "") + (now.trace.sample || now.trace.column)).replace(/[^\w .()+-]+/g, "_");
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("xmlns", SVG_NS);
    drawPlot(svg, now.file, now.trace, now.result, { width: 1000, height: 480, view: state.view, zoom: state.zoom, title: plotTitle(now.trace, now.result), legend: true });
    svg.setAttribute("font-family", PICTURE_FONT);
    if (format === "svg") {
      const mm = (units) => (units / PLOT_UNITS_PER_INCH * 25.4).toFixed(2) + "mm";
      svg.setAttribute("width", mm(1000));
      svg.setAttribute("height", mm(svg.viewBox.baseVal.height));
      download(name + ".svg", new Blob(['<?xml version="1.0" encoding="UTF-8"?>\n', new XMLSerializer().serializeToString(svg), "\n"], { type: "image/svg+xml" }));
      return;
    }
    const button = $("png-button");
    const finish = (problem) => { button.disabled = false; showDownloads(); if (problem) showMessage(problem); };
    button.disabled = true;
    button.textContent = "Making the picture…";
    const scale = dpi / PLOT_UNITS_PER_INCH;
    const width = Math.round(1000 * scale), height = Math.round(svg.viewBox.baseVal.height * scale);
    svg.setAttribute("width", width);
    svg.setAttribute("height", height);
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml" }));
    const image = new Image();
    image.onload = async () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = width; canvas.height = height;
        const context = canvas.getContext("2d");
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, width, height);
        context.drawImage(image, 0, 0, width, height);
        // the pixels are read once; a canvas that is too large for the browser stays empty (not opaque)
        const pixels = format === "tiff" ? context.getImageData(0, 0, width, height) : context.getImageData(width - 1, height - 1, 1, 1);
        if (pixels.data[pixels.data.length - 1] !== 255) throw new Error("the canvas is too large for this browser");
        if (format === "tiff") download(name + ".tiff", makeTiff(pixels, dpi));
        else {
          const made = await new Promise((resolve) => canvas.toBlob(resolve, format === "jpeg" ? "image/jpeg" : "image/png", 0.95));
          if (!made) throw new Error("the browser returned no picture");
          const bytes = new Uint8Array(await made.arrayBuffer());
          if (format === "jpeg") download(name + ".jpg", jpegWithDpi(bytes, dpi));
          else download(name + ".png", pngWithDpi(bytes, dpi));
        }
        finish();
      } catch (error) {
        finish("This browser could not make a picture of " + width + " × " + height + " pixels (" + dpi + " dpi). Please choose a lower picture resolution in Settings.");
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    image.onerror = () => { URL.revokeObjectURL(url); finish("The plot could not be turned into a picture in this browser."); };
    image.src = url;
  }

  /* File formats and picture resolution of the downloads: remembered on this computer, and not part of the analysis settings. */
  function loadDownloads() {
    try {
      const saved = JSON.parse(localStorage.getItem(DOWNLOADS_KEY) || "null") || {};
      if (saved.results in RESULT_FORMATS) state.downloads.results = saved.results;
      if (saved.image in IMAGE_FORMATS) state.downloads.image = saved.image;
      if (IMAGE_DPI.includes(saved.dpi)) state.downloads.dpi = saved.dpi;
    } catch (error) { /* no saved choice */ }
    showDownloads();
  }

  function showDownloads() {
    $("set-results-format").value = state.downloads.results;
    $("set-image-format").value = state.downloads.image;
    $("set-image-dpi").value = String(state.downloads.dpi);
    $("set-image-dpi").disabled = state.downloads.image === "svg";        // a drawing has no pixels
    $("csv-button").textContent = "Download results (." + state.downloads.results + ")";
    $("png-button").textContent = "Download plot (." + (state.downloads.image === "jpeg" ? "jpg" : state.downloads.image) + (state.downloads.image === "svg" ? "" : ", " + state.downloads.dpi + " dpi") + ")";
  }

  function downloadsChanged() {
    state.downloads = { results: $("set-results-format").value, image: $("set-image-format").value, dpi: Number($("set-image-dpi").value) };
    try { localStorage.setItem(DOWNLOADS_KEY, JSON.stringify(state.downloads)); } catch (error) { /* private mode */ }
    showDownloads();
  }

  function printReport() {
    const report = $("print-report");
    report.textContent = "";
    report.append(el("h1", { text: "RNA integrity from CGE electropherograms" }));
    report.append(el("p", { class: "muted", text: "rnamint.com/cge · version " + state.info.version + " · " + stamp().replace("h", ":") }));
    report.append(el("p", { class: "muted", text: (changedSettings().length ? "Custom settings (not the standard method): " : "Standard method. Settings: ") + settingsSummary() }));
    const table = el("table", { class: "cge-table" }, el("thead", {}, el("tr", {},
      ...["File", "Well", "Sample", "RNA type", "Main peak (nt)", "Integrity (%)", "Status", "Notes"].map((h) => el("th", { text: h })))));
    const body = el("tbody");
    table.append(body);
    report.append(table);
    const plots = el("div", { class: "report-plots" });
    for (const file of state.files) {
      for (const trace of file.traces) {
        const r = file.results.get(trace.column) || {};
        const fitted = isFitted(r);
        body.append(el("tr", {},
          el("td", { text: file.name }), el("td", { text: trace.well }), el("td", { text: trace.sample }),
          el("td", { text: fitted ? r.rna_type : "–" }), el("td", { class: "num", text: fitted ? fmtSize(r.main_size_nt) : "–" }),
          el("td", { class: "num", text: fitted ? fmtPercent(r.integrity_percent) : "–" }),
          el("td", { text: (STATUS[r.status] || STATUS.skipped).label }),
          el("td", { text: fitted ? r.flags.join("; ") + (overrideOf(file.id, trace.column) ? (r.flags.length ? "; " : "") + "changed by the user" : "") : (r.message || "") })));
        if (!fitted) continue;
        const svg = document.createElementNS(SVG_NS, "svg");
        drawPlot(svg, file, trace, r, { width: 720, height: 300, view: "window", zoom: 1, title: plotTitle(trace, r), legend: true,
          show: { signal: true, fit: true, prosize: state.show.prosize } });
        svg.removeAttribute("width");
        svg.removeAttribute("height");
        plots.append(el("figure", {}, svg));
      }
    }
    const groups = replicateGroups();
    if (groups.length) {
      report.append(el("h2", { text: "Wells with the same sample name" }));
      report.append(replicateTable(groups, true));
    }
    report.append(plots);
    window.print();
  }

  // ------------------------------------------------------------------ setup

  function setup() {
    const zone = $("drop-zone"), input = $("file-input");
    $("choose-button").addEventListener("click", (event) => { event.stopPropagation(); input.click(); });
    $("demo-button").addEventListener("click", (event) => { event.stopPropagation(); loadDemo(); });
    zone.addEventListener("click", (event) => { if (event.target === zone || event.target.tagName === "P") input.click(); });
    zone.addEventListener("keydown", (event) => { if (event.target === zone && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); input.click(); } });
    input.addEventListener("change", () => { handleFiles(input.files); input.value = ""; });
    for (const type of ["dragenter", "dragover"]) {
      window.addEventListener(type, (event) => { event.preventDefault(); zone.classList.add("over"); });
    }
    for (const type of ["dragleave", "drop"]) {
      window.addEventListener(type, (event) => {
        event.preventDefault();
        if (type === "drop" || event.relatedTarget === null) zone.classList.remove("over");
      });
    }
    window.addEventListener("drop", (event) => handleFiles(event.dataTransfer && event.dataTransfer.files));

    $("type-all").addEventListener("change", settingsChanged);
    for (const id of ["set-window-lower", "set-window-upper", "set-neighbours", "set-prominence", "set-fit-level", "set-peak-shape", "set-definition", "set-min-size", "set-min-peak"]) {
      $(id).addEventListener("change", settingsChanged);
    }
    $("settings-panel").addEventListener("submit", (event) => event.preventDefault());
    $("settings-button").addEventListener("click", () => {
      const panel = $("settings-panel");
      panel.hidden = !panel.hidden;
      $("settings-button").setAttribute("aria-expanded", String(!panel.hidden));
    });
    $("settings-reset").addEventListener("click", resetSettings);

    for (const button of document.querySelectorAll("[data-view]")) {
      button.addEventListener("click", () => { state.view = button.dataset.view; renderDetail(); });
    }
    for (const button of document.querySelectorAll("[data-zoom]")) {
      button.addEventListener("click", () => { state.zoom = Number(button.dataset.zoom); renderDetail(); });
    }
    for (const box of document.querySelectorAll("[data-show]")) {
      box.addEventListener("change", () => { state.show[box.dataset.show] = box.checked; renderDetail(); });
    }
    $("set-results-format").addEventListener("change", downloadsChanged);
    $("set-image-format").addEventListener("change", downloadsChanged);
    for (const dpi of IMAGE_DPI) $("set-image-dpi").append(el("option", { value: String(dpi), text: dpi + " dpi" }));
    $("set-image-dpi").addEventListener("change", downloadsChanged);
    loadDownloads();
    $("reset-sample").addEventListener("click", async () => {
      const now = current();
      if (!now) return;
      if (state.overrides[now.file.id]) delete state.overrides[now.file.id][now.trace.column];
      if (state.labels[now.file.id]) delete state.labels[now.file.id][now.trace.column];
      await analyseOne(now.file, now.trace.column);
      render();
    });
    $("csv-button").addEventListener("click", downloadResults);
    $("png-button").addEventListener("click", downloadPlot);
    $("report-button").addEventListener("click", printReport);

    let resizeTimer = null;
    new ResizeObserver(() => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (state.files.length) renderDetail(); }, 120); }).observe($("plot-wrap"));

    startEngine();
    // rnamint.com/cge/?demo opens the page with the example data
    if (new URLSearchParams(window.location.search).has("demo")) loadDemo();
  }

  // for automated checks of the page
  window.cgeTest = { state, loadDemo, resultsWorkbook, resultsCsv, makeTiff, pngWithDpi, jpegWithDpi,
    addFile: (name, text) => whenReady(() => (text.slice(0, 5000).includes("Peak ID") ? addPeakTable(name, text) : addFile(name, text))) };

  setup();
})();

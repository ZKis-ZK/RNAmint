/* CGE integrity: page logic.
   Reads the files in the browser, sends them to the analysis worker (Python in
   Pyodide), and draws the traces with the fitted peaks. No data leaves the page. */

"use strict";

(() => {
  const PYODIDE_URL = "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/";
  const ASSETS = "0.2.0";      // added to the addresses of worker.js and cge_core.py, so that a browser never mixes versions
  const SETTINGS_KEY = "cge-settings-v2";   // a new key with each new standard method: saved settings start from the standard again
  const REPLICATE_LIMIT = 5;                  // wells with the same name that differ by more than this many points are marked
  const SVG_NS = "http://www.w3.org/2000/svg";
  const FONT = "'Plus Jakarta Sans', Arial, Helvetica, sans-serif";
  const COLOR = {
    trace: "#29333f", main: "#257de0", other: "#f47230", fit: "#00b894", base: "#7c8b98",
    band: "#e9f4f2", bandEdge: "#4a8880", grid: "#e7ecef", axis: "#b8c4cc", text: "#4a5a68", ink: "#29333f",
  };

  const $ = (id) => document.getElementById(id);
  const state = {
    info: null,          // version, defaults and presets from the Python core
    files: [],           // loaded files with their traces and results
    overrides: {},       // fileId -> column -> choices made for one sample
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
      peak_prominence: d.peak_prominence, fit_level: d.fit_level, peak_tail: d.peak_tail, area_axis: d.area_axis,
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
    $("set-area-axis").value = s.area_axis;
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
      area_axis: $("set-area-axis").value,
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
    const file = { id, name, axis: loaded.axis, axisLabel: loaded.axis_label, x: loaded.x, traces: loaded.traces, results: new Map() };
    state.files.push(file);
    if (file.axis === "time") {
      showMessage(name + ": this export has time on the x-axis, so the samples cannot be analysed. " +
        "Export the electropherogram from ProSize again with the size (nt) on the x-axis.", "warning");
    } else if (file.axis === "size_bp") {
      showMessage(name + ": the sizes are in bp (a DNA method). The file is analysed in the same way; read nt as bp.", "warning");
    }
    await analyseFile(file);
    if (!state.selected) selectFirst();
    render();
  }

  async function analyseFile(file) {
    const results = await call("analyse", { fileId: file.id, settings: state.settings, overrides: state.overrides[file.id] || {} });
    file.results = new Map(results.map((r) => [r.column, r]));
  }

  async function analyseOne(file, column) {
    const results = await call("analyse", { fileId: file.id, settings: state.settings, overrides: state.overrides[file.id] || {}, column });
    for (const r of results) file.results.set(r.column, r);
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
          await addFile(f.name, await f.text());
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
          el("span", { class: "muted", text: " · " + count + (count === 1 ? " sample" : " samples") }),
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

  /* Draws one trace with its fit into an <svg>. Returns the scales, for the interaction layer. */
  function drawPlot(svg, file, trace, result, options) {
    const W = options.width, H = options.height;
    svg.textContent = "";
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.setAttribute("width", W);
    svg.setAttribute("height", H);
    svg.setAttribute("font-family", FONT);
    const margin = { left: 70, right: 16, top: options.title ? 38 : 16, bottom: 44 };
    const plotW = W - margin.left - margin.right, plotH = H - margin.top - margin.bottom;
    const x = file.x, y = trace.y, n = x.length;
    const fitted = isFitted(result);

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
    if (fitted) {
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
    svg.append(svgEl("text", { x: margin.left + plotW / 2, y: H - 6, "text-anchor": "middle", "font-size": 11, fill: COLOR.text },
      file.axis === "size_bp" ? "Size (bp)" : file.axis === "time" ? "Time" : "Size (nt)"));

    const layer = svgEl("g", { "clip-path": "url(#" + clipId + ")" });
    svg.append(layer);

    let baseline = () => 0, model = () => 0;
    if (fitted) {
      // The baseline is one straight line through the two baseline points.
      // If the user moved a point, it is level outside the two points.
      const [pl, pr] = result.baseline_points, [bl, br] = result.baseline_rfu;
      const level = result.baseline_set_by_user;
      baseline = (i) => bl + (br - bl) * ((level ? clamp(i, pl, pr) : i) - pl) / ((pr - pl) || 1);
      const peaks = result.peaks;
      // each fitted peak comes from the analysis as its values at the data points
      const curveAt = (p, i) => {
        const k = i - p.curve_start, last = p.curve.length - 1;
        if (k < 0 || k > last || last < 0) return 0;
        const j = Math.min(Math.floor(k), last - 1);
        return j < 0 ? p.curve[0] : p.curve[j] + (p.curve[j + 1] - p.curve[j]) * (k - j);
      };
      model = (i) => peaks.reduce((sum, p) => sum + curveAt(p, i), 0);

      // fitted peaks, as fills on the baseline
      const ordered = peaks.slice().sort((a, b) => (a.main ? 1 : 0) - (b.main ? 1 : 0));
      for (const p of ordered) {
        const a = Math.max(i0, p.curve_start), b = Math.min(i1, p.curve_start + p.curve.length - 1);
        if (b <= a) continue;
        let upper = "", lower = "";
        for (let i = a; i <= b; i++) {
          upper += (i === a ? "M" : "L") + X(i).toFixed(2) + " " + Y(baseline(i) + curveAt(p, i)).toFixed(2);
          lower = "L" + X(i).toFixed(2) + " " + Y(baseline(i)).toFixed(2) + lower;
        }
        const color = p.main ? COLOR.main : COLOR.other;
        layer.append(svgEl("path", { d: upper + lower + "Z", fill: color, "fill-opacity": 0.28, stroke: "none" }));
      }

      // baseline
      const corners = [i0, clamp(pl, i0, i1), clamp(pr, i0, i1), i1];
      layer.append(svgEl("polyline", { points: corners.map((i) => X(i).toFixed(2) + "," + Y(baseline(i)).toFixed(2)).join(" "),
        fill: "none", stroke: COLOR.base, "stroke-width": 1.5 }));
    }

    if (fitted) {
      // sum of the fitted peaks
      const a = Math.max(i0, result.window_points[0]), b = Math.min(i1, result.window_points[1]);
      let path = "";
      for (let i = a; i <= b; i++) path += (i === a ? "M" : "L") + X(i).toFixed(2) + " " + Y(baseline(i) + model(i)).toFixed(2);
      layer.append(svgEl("path", { d: path, fill: "none", stroke: COLOR.fit, "stroke-width": 3, "stroke-linejoin": "round" }));
    }

    // measured signal
    let d = "";
    for (let i = i0; i <= i1; i++) d += (i === i0 ? "M" : "L") + X(i).toFixed(2) + " " + Y(y[i]).toFixed(2);
    layer.append(svgEl("path", { d, fill: "none", stroke: COLOR.trace, "stroke-width": 1.4, "stroke-linejoin": "round" }));


    if (fitted) {

      // direct labels: the main peak, and up to three other peaks
      const others = result.peaks.filter((p) => !p.main).sort((a, b) => b.height_rfu - a.height_rfu).slice(0, 3);
      const boxes = [];
      for (const p of result.peaks.filter((q) => q.main).concat(others)) {
        const px = X(p.centre_point);
        if (px < margin.left + 4 || px > margin.left + plotW - 4) continue;
        const py = clamp(Y(baseline(p.centre_point) + p.height_rfu) - 7, margin.top + 12, margin.top + plotH - 4);
        const label = whole.format(p.size_nt) + " nt";
        const half = label.length * 3.3 + 4;
        if (boxes.some((b) => Math.abs(b.px - px) < b.half + half && Math.abs(b.py - py) < 14)) continue;
        boxes.push({ px, py, half });
        const anchor = px + half > margin.left + plotW ? "end" : px - half < margin.left ? "start" : "middle";
        svg.append(svgEl("text", { x: px, y: py, "text-anchor": anchor, "font-size": 11, "font-weight": p.main ? 700 : 500,
          fill: COLOR.ink, stroke: "#ffffff", "stroke-width": 3, "paint-order": "stroke" }, label));
      }
    }

    svg.append(svgEl("rect", { x: margin.left, y: margin.top, width: plotW, height: plotH, fill: "none", stroke: COLOR.axis, "stroke-width": 1 }));
    return { X, Xinv, Y, i0, i1, margin, plotW, plotH, baseline, model, fitted };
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
      if (scale.fitted && i >= result.window_points[0] && i <= result.window_points[1]) {
        tooltip.append(el("div", {}, el("span", { class: "key key-line key-fit" }), el("b", { text: whole.format(scale.baseline(i) + scale.model(i)) + " RFU" }), " fitted peaks"));
      }
      tooltip.hidden = false;
      const wrap = $("plot-wrap").getBoundingClientRect();
      const left = event.clientX - wrap.left, topPx = event.clientY - wrap.top;
      const flip = left > wrap.width - 190;
      tooltip.style.left = (flip ? left - tooltip.offsetWidth - 14 : left + 14) + "px";
      tooltip.style.top = Math.max(4, topPx - 10) + "px";
    });
    surface.addEventListener("pointerleave", hideHover);
    if (!scale.fitted) return;

    surface.addEventListener("dblclick", (event) => {
      const size = sizeAt(file.x, pointerIndex(event));
      setOverride(file, trace.column, { main_size_nt: size, window_lower_nt: null, window_upper_nt: null, baseline_left_nt: null, baseline_right_nt: null });
    });

    const dragHandle = (node, onMove, onDrop) => {
      node.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        node.setPointerCapture(event.pointerId);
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
      for (const id of ["detail-figure", "plot-tools", "legend", "plot-hint", "peak-block"]) show(id, false);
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
      $("detail-value").textContent = fmtPercent(result.integrity_percent) + " %";
      $("detail-value-label").textContent = result.rna_type === "circRNA" ? "main peak (share of total)" : "integrity";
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
    show("legend", fitted);
    show("plot-hint", fitted);
    show("peak-block", fitted);
    $("reset-sample").hidden = !overrideOf(file.id, trace.column);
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

    const rows = $("peak-rows");
    rows.textContent = "";
    if (fitted) {
      for (const p of result.peaks) {
        const label = p.main ? "Main peak" : p.shoulder ? "Shoulder" : "Peak";
        rows.append(el("tr", { class: p.main ? "peak-main" : "" },
          el("td", {}, el("span", { class: "key key-fill " + (p.main ? "key-main" : "key-other") }), label),
          el("td", { class: "num", text: fmtSize(p.size_nt) }),
          el("td", { class: "num", text: fmtSize(p.height_rfu) }),
          el("td", { class: "num", text: fmtSize(p.fwhm_nt) }),
          el("td", { class: "num strong", text: fmtPercent(p.percent_of_total) }),
          el("td", {}, p.main ? null : el("button", {
            type: "button", class: "link-button", text: "Make main",
            onclick: () => setOverride(file, trace.column, { main_size_nt: p.size_nt, window_lower_nt: null, window_upper_nt: null, baseline_left_nt: null, baseline_right_nt: null }),
          }))));
      }
      rows.append(el("tr", { class: "peak-rest" },
        el("td", { text: "Not fitted (fragments, smear)" }), el("td", {}), el("td", {}), el("td", {}),
        el("td", { class: "num", text: fmtPercent(result.unassigned_percent) }), el("td", {})));
    }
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

  function resultsCsv() {
    const header = ["file", "well", "sample", "rna_type", "rna_type_from", "main_peak_nt", "integrity_percent", "other_peaks_percent",
      "not_fitted_percent", "main_peak_height_rfu", "main_peak_fwhm_nt", "number_of_peaks", "peaks_nt_and_percent",
      "window_from_nt", "window_to_nt", "baseline_left_nt", "baseline_right_nt", "baseline_left_rfu", "baseline_right_rfu",
      "fit_r2", "baseline_check_percent", "status", "notes", "replicate_wells", "replicate_mean_percent", "replicate_sd_percent",
      "method", "changed_by_user", "tool_version", "settings"];
    const lines = [header.join(",")];
    const round = (v, digits) => (v === null || v === undefined ? "" : Number(v).toFixed(digits));
    const settings = JSON.stringify(state.settings);
    const method = changedSettings().length ? "custom settings" : "standard";
    const groups = replicateGroups();
    for (const file of state.files) {
      for (const trace of file.traces) {
        const r = file.results.get(trace.column) || {};
        const o = overrideOf(file.id, trace.column);
        const fitted = isFitted(r);
        const group = groups.find((g) => g.file === file && g.members.some((m) => m.trace.column === trace.column));
        const from = !fitted ? "" : (o && o.rna_type) ? "set for this sample" : state.settings.rna_type !== "auto" ? "set for all samples" : "guessed";
        lines.push([
          file.name, trace.well, trace.sample, fitted ? r.rna_type : "", from,
          fitted ? round(r.main_size_nt, 0) : "", fitted ? round(r.integrity_percent, 2) : "",
          fitted ? round(r.other_peaks_percent, 2) : "", fitted ? round(r.unassigned_percent, 2) : "",
          fitted ? round(r.main_height_rfu, 1) : "", fitted ? round(r.main_fwhm_nt, 1) : "",
          fitted ? r.peaks.length : "",
          fitted ? r.peaks.map((p) => round(p.size_nt, 0) + " nt: " + round(p.percent_of_total, 1) + " %" + (p.main ? " (main)" : "")).join("; ") : "",
          fitted ? round(r.window_nt[0], 0) : "", fitted ? round(r.window_nt[1], 0) : "",
          fitted ? round(r.baseline_nt[0], 0) : "", fitted ? round(r.baseline_nt[1], 0) : "",
          fitted ? round(r.baseline_rfu[0], 2) : "", fitted ? round(r.baseline_rfu[1], 2) : "",
          fitted ? round(r.fit_r2, 3) : "", fitted ? round(r.baseline_doubt_percent, 1) : "",
          (STATUS[r.status] || STATUS.skipped).label,
          fitted ? r.flags.join("; ") : (r.message || ""),
          group ? group.wells : "", group && group.samePeak ? round(group.mean, 2) : "", group && group.samePeak ? round(group.sd, 2) : "",
          fitted ? method : "", o ? Object.keys(o).join("; ") : "",
          state.info.version, settings,
        ].map(csvCell).join(","));
      }
    }
    return "﻿" + lines.join("\r\n") + "\r\n";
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
      "areas over " + (s.area_axis === "size" ? "size (nt)" : "migration time"),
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

  function downloadPng() {
    const now = current();
    if (!now) return;
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("xmlns", SVG_NS);
    drawPlot(svg, now.file, now.trace, now.result, { width: 1000, height: 480, view: state.view, zoom: state.zoom, title: plotTitle(now.trace, now.result) });
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml" }));
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = 2000; canvas.height = 960;
      const context = canvas.getContext("2d");
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      canvas.toBlob((blob) => {
        const name = ((now.trace.well ? now.trace.well + " " : "") + (now.trace.sample || now.trace.column)).replace(/[^\w .()+-]+/g, "_");
        download(name + ".png", blob);
      }, "image/png");
    };
    image.onerror = () => { URL.revokeObjectURL(url); showMessage("The plot could not be turned into an image in this browser."); };
    image.src = url;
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
        drawPlot(svg, file, trace, r, { width: 720, height: 300, view: "window", zoom: 1, title: plotTitle(trace, r) });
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
    for (const id of ["set-window-lower", "set-window-upper", "set-neighbours", "set-prominence", "set-fit-level", "set-peak-shape", "set-area-axis", "set-min-size", "set-min-peak"]) {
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
    $("reset-sample").addEventListener("click", async () => {
      const now = current();
      if (!now) return;
      delete state.overrides[now.file.id][now.trace.column];
      await analyseOne(now.file, now.trace.column);
      render();
    });
    $("csv-button").addEventListener("click", () => download("CGE integrity results " + stamp() + ".csv", new Blob([resultsCsv()], { type: "text/csv" })));
    $("png-button").addEventListener("click", downloadPng);
    $("report-button").addEventListener("click", printReport);

    let resizeTimer = null;
    new ResizeObserver(() => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (state.files.length) renderDetail(); }, 120); }).observe($("plot-wrap"));

    startEngine();
    // rnamint.com/cge/?demo opens the page with the example data
    if (new URLSearchParams(window.location.search).has("demo")) loadDemo();
  }

  // for automated checks of the page
  window.cgeTest = { state, addFile: (name, text) => whenReady(() => addFile(name, text)), loadDemo };

  setup();
})();

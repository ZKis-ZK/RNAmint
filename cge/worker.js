/* Runs the Python analysis (cge_core.py) off the main thread, with Pyodide.
   The page starts this worker from a blob, so the page's content security
   policy applies to it too: it can download the pinned Pyodide files and
   nothing else, and it cannot send data anywhere. */

"use strict";

let core = null;

async function start(message) {
  importScripts(message.pyodideUrl + "pyodide.js");
  const pyodide = await loadPyodide({ indexURL: message.pyodideUrl });
  await pyodide.loadPackage("numpy");
  pyodide.FS.writeFile("cge_core.py", message.source);
  core = pyodide.pyimport("cge_core");
  return JSON.parse(core.web_info());
}

function run(message) {
  switch (message.action) {
    case "load":
      return JSON.parse(core.web_load(message.fileId, message.fileName, message.text));
    case "analyse": {
      const settings = JSON.stringify(message.settings), overrides = JSON.stringify(message.overrides);
      // one sample only if a column is named
      return JSON.parse(message.column === undefined
        ? core.web_analyse(message.fileId, settings, overrides)
        : core.web_analyse(message.fileId, settings, overrides, message.column));
    }
    case "peaktable":
      return JSON.parse(core.web_peak_table(message.fileName, message.text));
    case "forget":
      core.web_forget(message.fileId);
      return {};
    case "demo":
      return { text: core.web_demo() };
    default:
      throw new Error("Unknown action: " + message.action);
  }
}

self.onmessage = async (event) => {
  const message = event.data;
  try {
    const result = message.action === "start" ? await start(message) : run(message);
    self.postMessage({ id: message.id, ok: true, result });
  } catch (error) {
    let text = String(error && error.message ? error.message : error);
    // Python errors arrive as a traceback: keep the last line, which is the message
    const lines = text.trim().split("\n");
    const last = lines[lines.length - 1];
    if (/^ValueError: /.test(last)) text = last.replace(/^ValueError: /, "");
    self.postMessage({ id: message.id, ok: false, error: text });
  }
};

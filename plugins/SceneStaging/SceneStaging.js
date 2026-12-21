// SceneStaging.js: play the scene you are tagging from a local SSD copy.
// The copy is made by the SceneStaging python task; this file swaps the video.js
// source to the staged file (served by Stash via custom_served_folders), keeps the
// playback position, and falls back to /scene/<id>/stream if anything is wrong.
// Public hooks for StashWorkspace later: window.SceneStaging.
(function () {
  "use strict";

  const ID = "SceneStaging";
  const BADGE = "scene-staging-badge";
  let cfg = null;
  let cur = null; // scene id on screen
  let timer = null;
  let started = false; // first onLocation() call has run
  const scenes = {}; // id -> { status, starting, job, jobId, swapped, failed, last, lastChange }
  const ent = (id) => (scenes[id] = scenes[id] || {});

  async function gql(query, variables) {
    const r = await fetch("/graphql", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) });
    const j = await r.json();
    if (j.errors) throw new Error(j.errors[0].message);
    return j.data;
  }

  const runTask = (name, args) =>
    gql(`mutation($n: String!, $a: [PluginArgInput!]) { runPluginTask(plugin_id: "${ID}", task_name: $n, args: $a) }`,
      { n: name, a: Object.entries(args).map(([key, v]) => ({ key, value: { str: String(v) } })) });

  async function loadCfg() {
    const d = await gql("{ configuration { plugins } }");
    const c = (d.configuration.plugins || {})[ID] || {};
    cfg = { enabled: !!c.enabled, auto: !!c.autoStage, url: (c.stagingUrl || "/custom/staging").replace(/\/+$/, "") };
  }

  async function fetchStatus(id) {
    try {
      const r = await fetch(`${cfg.url}/${id}.json?_=${Date.now()}`, { cache: "no-store" });
      if (!r.ok || !(r.headers.get("content-type") || "").includes("json")) return null;
      return await r.json();
    } catch (e) { return null; }
  }

  async function jobState(jobId) {
    try {
      const d = await gql("query($i: FindJobInput!) { findJob(input: $i) { status } }", { i: { id: String(jobId) } });
      return d.findJob ? d.findJob.status : null; // null = already finished and forgotten
    } catch (e) { return null; }
  }

  const getPlayer = () => document.querySelector("video-js")?.player || null;

  async function waitPlayer(id) {
    for (let i = 0; i < 50; i++) {
      const p = getPlayer();
      const src = p && p.currentSrc && p.currentSrc();
      if (p && src && (src.includes(`/scene/${id}/stream`) || src.includes(cfg.url))) return p;
      await new Promise((r) => setTimeout(r, 200));
    }
    return null;
  }

  // ---- status badge ----------------------------------------------------
  function render() {
    let el = document.getElementById(BADGE);
    if (!cfg || !cfg.enabled || !cur) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement("div");
      el.id = BADGE;
      Object.assign(el.style, { position: "fixed", left: "12px", bottom: "12px", zIndex: 9999, background: "#1a1a1a", color: "#eee",
        border: "1px solid #444", borderRadius: "6px", padding: "6px 10px", font: "12px sans-serif", display: "flex", gap: "8px", alignItems: "center" });
      document.body.appendChild(el);
    }
    const e = ent(cur), s = e.status;
    let text = "Streaming from array", action = ["Stage to SSD", () => startStage(cur)];
    if (s && s.state === "copying") {
      const pct = s.total ? Math.floor((100 * s.copied) / s.total) : 0;
      text = `Copying ${pct}%` + (s.speed ? ` · ${(s.speed / 1048576).toFixed(0)} MB/s` : "");
      action = ["Cancel", () => unstage(cur)];
    } else if (e.starting) {
      text = e.job === "READY" ? "Queued, waiting for Stash's job queue..." : "Starting copy...";
      action = ["Cancel", () => unstage(cur)];
    } else if (s && s.state === "ready" && e.swapped) {
      text = "Local (SSD)"; action = ["Unstage", () => unstage(cur)];
    } else if (s && s.state === "ready" && e.failed) {
      text = `Streaming from array (staged copy unusable: ${e.failed})`; action = ["Unstage", () => unstage(cur)];
    } else if (s && s.state === "ready") {
      text = "Staged, switching..."; action = ["Unstage", () => unstage(cur)];
    } else if (s && (s.state === "error" || s.state === "skipped")) {
      text = `Streaming from array · ${s.message || s.state}`; action = s.state === "error" ? ["Retry", () => startStage(cur)] : null;
    } else if (e.err) {
      text = `Streaming from array · ${e.err}`;
    }
    const span = document.createElement("span");
    span.textContent = text;
    const kids = [span];
    if (action) {
      const b = document.createElement("button");
      b.className = "btn btn-secondary btn-sm";
      b.textContent = action[0];
      b.onclick = action[1];
      kids.push(b);
    }
    el.replaceChildren(...kids);
  }

  // ---- staging control -------------------------------------------------
  function poll(id, ms) {
    clearTimeout(timer);
    timer = setTimeout(() => { if (cur === id) refresh(id); }, ms || 1000);
  }

  async function refresh(id) {
    const s = await fetchStatus(id);
    if (id !== cur) return;
    const e = ent(id);
    e.status = s;
    if (s && s.state === "copying") {
      e.starting = false;
      if (s.copied !== e.last) { e.last = s.copied; e.lastChange = Date.now(); }
      if (Date.now() - (e.lastChange || Date.now()) > 45000) { e.status = { state: "error", message: "copy stalled" }; render(); return; }
      poll(id);
    } else if (s && s.state === "ready") {
      e.starting = false;
      trySwap(id);
    } else if (e.starting) {
      // No status file yet: ask Stash where the task is. Queued behind other jobs is normal, so keep waiting.
      const js = e.jobId ? await jobState(e.jobId) : null;
      if (id !== cur) return;
      e.job = js;
      if (js === "READY" || js === "RUNNING") { e.doneAt = null; poll(id, js === "READY" ? 2000 : 1000); }
      else if (js === "FAILED" || js === "CANCELLED") { e.starting = false; e.err = `stage task ${js.toLowerCase()}; see Settings > Logs`; }
      else {
        e.doneAt = e.doneAt || Date.now(); // finished (or forgotten) but no status yet: short grace period
        if (Date.now() - e.doneAt > 10000) { e.starting = false; e.err = "task finished but wrote no status; check Settings > Logs and the Docker mapping"; }
        else poll(id);
      }
    }
    render();
  }

  async function startStage(id) {
    if (!cfg || !cfg.enabled) return;
    const e = ent(id);
    Object.assign(e, { starting: true, job: null, jobId: null, doneAt: null, failed: null, err: null, last: null, lastChange: Date.now() });
    render();
    try { e.jobId = (await runTask("Stage Scene", { scene_id: id })).runPluginTask; } catch (err) { e.starting = false; e.err = err.message; render(); return; }
    poll(id);
  }

  function revertSwap(id, why) {
    const e = ent(id), p = getPlayer();
    if (!e.swapped || !p || !e.orig) return;
    const t = p.currentTime() || 0, playing = !p.paused();
    if (e.clear) { e.clear(); e.clear = null; } // drop the swap's own handlers so they can't fire on the restored source
    e.swapped = false;
    if (why) e.failed = why;
    p.error(null);
    p.preload("metadata"); // a paused player with preload "none" would never load, so the position could not be restored
    p.src(e.orig);
    p.one("loadedmetadata", () => { p.preload(e.preload || "none"); p.currentTime(t); if (playing) p.play()?.catch(() => {}); });
    render();
  }

  async function unstage(id, leaving) {
    if (!leaving) revertSwap(id); // when leaving, the player already belongs to the next scene
    clearTimeout(timer);
    try { await runTask("Unstage Scene", { scene_id: id }); } catch (err) { console.warn(`[${ID}]`, err); }
    delete scenes[id];
    render();
  }

  async function trySwap(id) {
    const e = ent(id), s = e.status;
    if (e.swapped || e.failed || e.swapping || !s || s.state !== "ready") return;
    e.swapping = true;
    try {
      const p = await waitPlayer(id);
      if (!p || id !== cur) return;
      const url = `${cfg.url}/${encodeURIComponent(s.file)}`;
      let ok = false;
      try {
        const r = await fetch(url, { method: "HEAD", cache: "no-store" });
        ok = r.ok && Number(r.headers.get("content-length")) === s.total;
      } catch (err) { /* ok stays false */ }
      if (!ok) { e.failed = "file missing or wrong size"; return; }
      const first = p.currentSources()[0] || {};
      const pos = p.currentTime(), playing = !p.paused();
      e.preload = p.preload();
      e.orig = p.currentSources();
      e.swapped = true;
      const guard = setTimeout(() => revertSwap(id, "staged copy did not start"), 12000);
      const onMeta = () => { clearTimeout(guard); p.off("loadedmetadata", onMeta); p.preload(e.preload); p.currentTime(pos); if (playing) p.play()?.catch(() => {}); };
      const onErr = () => revertSwap(id, "staged copy errored");
      e.clear = () => { clearTimeout(guard); p.off("loadedmetadata", onMeta); p.off("error", onErr); };
      p.on("loadedmetadata", onMeta);
      p.on("error", onErr);
      p.preload("metadata"); // Stash starts the player with preload "none"; a paused player would never load the staged file
      p.src([{ src: url, type: first.type || "video/mp4", label: "Staged (SSD)" }]);
    } finally { e.swapping = false; render(); }
  }

  // ---- navigation ------------------------------------------------------
  function onLocation() {
    const m = location.pathname.match(/^\/scenes\/(\d+)/);
    const id = m ? m[1] : null;
    if (id === cur && started) return;
    const prev = cur;
    cur = id;
    started = true;
    clearTimeout(timer);
    // Leaving a scene deletes its copy, including one still queued or just starting (no status file yet).
    if (prev && scenes[prev] && (scenes[prev].status || scenes[prev].starting)) unstage(prev, true);
    render();
    if (!cfg || !cfg.enabled) return;
    // Clean on every scene navigation (and at load): drops orphans, partial copies and anything but this scene.
    runTask("Clean Staging", { keep: JSON.stringify(id ? [id] : []) }).catch(() => {});
    if (!id) return;
    fetchStatus(id).then((s) => {
      if (id !== cur) return;
      ent(id).status = s;
      if (!s && cfg.auto) startStage(id); else refresh(id);
    });
  }

  async function init() {
    try { await loadCfg(); } catch (e) { return; }
    if (!cfg.enabled) return;
    if (window.PluginApi && window.PluginApi.Event) window.PluginApi.Event.addEventListener("stash:location", onLocation);
    else setInterval(onLocation, 1000);
    onLocation();
  }

  window.SceneStaging = {
    stage: startStage,
    unstage,
    cleanup: (keep) => runTask("Clean Staging", { keep: JSON.stringify(keep || []) }),
    status: (id) => (scenes[id] || {}).status || null,
  };
  init();
})();

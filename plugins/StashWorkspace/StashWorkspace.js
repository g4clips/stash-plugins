// StashWorkspace.js
// One workspace for finding and applying scene metadata from many sources.
// Sources are separate plugins found at runtime: any enabled plugin with a
// "Workspace Sources" task (see wsource.py in StashWorkspace - Data18 etc.).
//
//   Hub        "Workspace" button on a scene page (this scene, or its group's
//              virtual scenes when it is a group's original) and on the
//              Scenes page (every scene on the page, one after another).
//   Sources    Python-side modules (sources/*.py) that each return records
//              in one shape; the panel gathers them into one record per scene.
//   Apply      panel.js's Compare & Apply screen (TagChips, tag groups,
//              studio/performer pickers, Mark Organized, zzz-upload).
//   Complete   "Complete Scene" marks a scene done (custom field
//              workspace_complete) and moves to the next one.
//
// Virtual scenes are created exactly as the Marker Scenes plugin creates
// them (zzz-virtual marker + fileless scene linking to ?t=, original moved
// to index 99), so its player redirect keeps working.

(function () {
  "use strict";
  if (window._stashWorkspaceLoaded) return;
  window._stashWorkspaceLoaded = true;

  const PLUGIN_ID = "StashWorkspace";
  const RESULT_TAG = "__stashworkspace_result__";
  const SESSION_KEY = "stashworkspace.session";
  const DONE_FIELD = "workspace_complete";
  const SCENE_BTN_ID = "sw-scene-btn";
  const LIST_BTN_ID = "sw-list-btn";
  const VIRTUAL_URL = /\/scenes\/(\d+)\?t=(\d+)/;
  const DEFAULT_TEMPLATE = "{group} - Scene {n}";

  // Settings (also on Settings → Plugins → StashWorkspace).
  async function readSettings() {
    const d = await gql(`{ configuration { plugins } }`);
    const c = (d.configuration.plugins || {})[PLUGIN_ID] || {};
    return {
      raw: c,
      virtualTitleTemplate: (c.virtualTitleTemplate || "").trim() || DEFAULT_TEMPLATE,
      keepVirtualTitles: !!c.keepVirtualTitles,
      skipMalePerformers: !!c.skipMalePerformers,
      markOrganizedDefault: !!c.markOrganizedDefault,
      addZzzUploadTagDefault: !!c.addZzzUploadTagDefault,
    };
  }
  const virtualTitle = (tpl, group, n) => tpl.replaceAll("{group}", group).replaceAll("{n}", String(n));

  // ── Small helpers ──────────────────────────────────────────────────────────

  const sceneIdOf = path => path.match(/^\/scenes\/(\d+)/)?.[1] || null;
  const SS = () => window.StashWorkspacePanel;
  const H = () => window.StashWorkspacePanel.host;
  const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  function fmt(sec) {
    if (sec == null || isNaN(sec)) return "?";
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  async function gql(query, variables = {}) {
    const resp = await fetch("/graphql", {
      method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include",
      body: JSON.stringify({ query, variables }),
    });
    const json = await resp.json();
    if (json.errors) throw new Error(json.errors.map(e => e.message).join("; "));
    return json.data;
  }

  let busy = 0;
  const busyListeners = new Set();
  function setBusy(on) {
    busy += on ? 1 : -1;
    busyListeners.forEach(f => f(busy > 0));
  }

  // Tasks run one at a time (they share one result tag).
  let taskChain = Promise.resolve();
  function runTask(taskName, args, pluginId = PLUGIN_ID) {
    const next = taskChain.then(() => runTaskNow(taskName, args, pluginId));
    taskChain = next.catch(() => {});
    return next;
  }

  async function runTaskNow(taskName, args, pluginId) {
    const resultTag = pluginId === PLUGIN_ID ? RESULT_TAG : `__wsrc_${pluginId}__`;
    setBusy(true);
    try {
      const argsArray = Object.entries(args).map(([key, value]) => ({
        key, value: { str: typeof value === "string" ? value : JSON.stringify(value) },
      }));
      const start = await gql(`mutation R($name: String!, $args: [PluginArgInput!]) {
        runPluginTask(plugin_id: "${pluginId}", task_name: $name, args: $args) }`, { name: taskName, args: argsArray });
      const jobId = start.runPluginTask;
      for (let i = 0; i < 120; i++) {
        await new Promise(r => setTimeout(r, 700));
        const jd = await gql(`query($input: FindJobInput!) { findJob(input: $input) { status description } }`, { input: { id: jobId } });
        const job = jd.findJob;
        if (!job || job.status === "FINISHED") break;
        if (job.status === "FAILED") throw new Error(job.description || `${taskName} failed`);
      }
      const td = await gql(`{ findTags(filter: { q: ${JSON.stringify(resultTag)}, per_page: 5 }) { tags { id name description } } }`);
      const tag = (td.findTags.tags || []).find(t => t.name === resultTag);
      if (!tag?.description) throw new Error(`${taskName} returned nothing. Check Settings → Logs.`);
      gql(`mutation D($id: ID!) { tagDestroy(input: { id: $id }) }`, { id: tag.id }).catch(() => {});
      const result = JSON.parse(tag.description);
      if (result.ok === false) throw new Error(result.error || `${taskName} failed`);
      return result.output;
    } finally { setBusy(false); }
  }

  const SCENE_FIELDS = `id title date details urls organized custom_fields
    files { id basename duration fingerprints { type value } }
    studio { id name }
    performers { id name }
    stash_ids { endpoint stash_id }
    groups { group { id name urls } scene_index }
    paths { screenshot }`;

  async function loadScene(id) {
    return (await gql(`query($id: ID!) { findScene(id: $id) { ${SCENE_FIELDS} } }`, { id })).findScene;
  }

  const isDone = s => !!(s?.custom_fields || {})[DONE_FIELD];
  const isVirtual = s => (s.files || []).length === 0 && (s.urls || []).some(u => VIRTUAL_URL.test(u));
  const movieUrlOf = g => (g?.urls || []).find(u => u.includes("data18.com/movies/")) || null;

  // A group's original: a scene with a file, in a group that has a movie URL
  // or where it already sits at index 99.
  function groupOfOriginal(scene) {
    if (!scene || !(scene.files || []).length) return null;
    const g = (scene.groups || []).find(x => x.scene_index === 99 || movieUrlOf(x.group));
    return g ? g.group : null;
  }

  // ── Session (per browser tab) ──────────────────────────────────────────────
  // { mode: "scenes", ids, i, back }   one scene per page load
  // { mode: "group", originalId, groupId, targetId }   stays on the original

  const readSession = () => { try { return JSON.parse(sessionStorage.getItem(SESSION_KEY)); } catch (_) { return null; } };
  const writeSession = s => sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
  const clearSession = () => sessionStorage.removeItem(SESSION_KEY);

  let openFor = null;     // scene page the panel is open on
  let reopening = false;  // switching target scene: ignore SuperScrape's onClose

  // ── Opening the panel ──────────────────────────────────────────────────────

  function openPanel(targetId, render) {
    reopening = true;
    const bar = SS().open(targetId, {
      onApplied: () => renderApplied(targetId),
      onDeleted: id => (readSession()?.mode === "scenes" ? removeFromQueue(id) : renderOverview()),
      onClose: () => { if (!reopening) { clearSession(); openFor = null; } },
      onBusy: setBusy,
    }, () => { reopening = false; render(); });
    reopening = false;
    buildToolbar(bar, targetId);
  }

  function buildToolbar(bar, targetId) {
    const s = readSession();
    const buttons = [];
    const add = (label, onClick, opts = {}) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `swp-btn ${opts.primary ? "swp-btn-primary" : "swp-btn-secondary"}`;
      b.textContent = label;
      if (opts.id) b.id = opts.id;
      b.onclick = onClick;
      if (opts.off) { b.disabled = true; b.dataset.off = "1"; }
      bar.appendChild(b);
      buttons.push(b);
      return b;
    };
    const pos = document.createElement("div");
    pos.className = "swp-ws-pos sw-pos";
    bar.appendChild(pos);

    if (s?.mode === "group") {
      const pick = document.createElement("select");
      pick.id = "sw-pick";
      pick.className = "sw-pick";
      pick.title = "Pick a virtual scene";
      pick.onchange = () => pick.value === "overview" ? renderOverview() : processVirtual(pick.value);
      bar.appendChild(pick);
      buttons.push(pick);
      fillPicker(targetId);
      add("Overview", () => renderOverview());
    } else if (s?.mode === "scenes") {
      pos.textContent = `Scene ${s.i + 1} of ${s.ids.length} on this page`;
      add("Previous", () => moveQueue(-1), { off: s.i === 0 });
      add("Skip", () => moveQueue(1));
      add("Delete & Next", () => SS().confirmDelete(targetId));
    }
    if (targetId !== s?.originalId) {
      add("Tag manually", () => manualTag(targetId));
      add("Complete Scene", () => completeScene(targetId), { primary: true, id: "sw-complete" });
    }
    add("Exit", exitWorkspace);
    const onBusy = b => buttons.forEach(x => { x.disabled = b || x.dataset.off === "1"; });
    busyListeners.clear();
    busyListeners.add(onBusy);
  }

  async function fillPicker(targetId) {
    const s = readSession();
    const pick = document.getElementById("sw-pick");
    if (!pick || !s) return;
    const vs = await virtualScenes(s.groupId);
    const done = vs.filter(isDone).length;
    pick.innerHTML = `<option value="overview">Overview (${done}/${vs.length} complete)</option>` +
      vs.map(v => `<option value="${v.id}">${isDone(v) ? "✓" : "○"} Scene ${v.index} · ${esc(fmt(v.start))}</option>`).join("");
    pick.value = vs.some(v => v.id === targetId) ? targetId : "overview";
    const pos = document.querySelector(".sw-pos");
    if (pos) pos.textContent = `Virtual scenes: ${done} of ${vs.length} complete`;
  }

  function exitWorkspace() {
    const s = readSession();
    clearSession();
    openFor = null;
    SS().close();
    if (s?.mode === "scenes" && s.back) location.assign(s.back);
  }

  // ── Scene-page entry ───────────────────────────────────────────────────────

  async function startFromScene(sceneId) {
    const scene = await loadScene(sceneId);
    const group = groupOfOriginal(scene);
    if (group) {
      writeSession({ mode: "group", originalId: sceneId, groupId: group.id, targetId: null });
      openFor = sceneId;
      openPanel(sceneId, renderOverview);
    } else {
      writeSession({ mode: "scenes", ids: [sceneId], i: 0, back: null });
      openFor = sceneId;
      openPanel(sceneId, () => renderSources(sceneId));
    }
  }

  // ── Scenes-page queue (folded in from TaggingWorkspace) ────────────────────

  function pageSceneIds() {
    const links = document.querySelectorAll(".scene-card a[href], .scene-list a[href], .scene-table a[href], .wall-item a[href]");
    const ids = [...links].map(a => sceneIdOf(new URL(a.href, location.origin).pathname)).filter(Boolean);
    return [...new Set(ids)];
  }

  const goQueue = q => { writeSession(q); location.assign(`/scenes/${q.ids[q.i]}`); };

  async function moveQueue(step) {
    const q = readSession();
    await SS().remember?.(q.ids[q.i]);
    const i = q.i + step;
    if (i < 0) return;
    if (i >= q.ids.length) { finishQueue(); return; }
    goQueue({ ...q, i });
  }

  function removeFromQueue(id) {
    const q = readSession();
    q.ids = q.ids.filter(x => x !== id);
    if (q.i >= q.ids.length) { finishQueue(); return; }
    goQueue(q);
  }

  function finishQueue() {
    const q = readSession();
    H().content().innerHTML = `<div class="swp-success">✓ That was the last scene on this page.</div>`;
    setTimeout(() => { clearSession(); location.assign(q?.back || "/scenes"); }, 1500);
  }

  // ── Group overview: Data18 info, virtual scene creation, progress ──────────

  async function virtualScenes(groupId) {
    const d = await gql(`query($g: [ID!]) { findScenes(scene_filter: { groups: { value: $g, modifier: INCLUDES } }, filter: { per_page: -1 }) {
      scenes { id title urls custom_fields organized files { id } stash_ids { endpoint } groups { group { id } scene_index } } } }`, { g: [groupId] });
    const list = d.findScenes.scenes.filter(isVirtual).map(s => {
      const m = s.urls.find(u => VIRTUAL_URL.test(u)).match(VIRTUAL_URL);
      const gi = s.groups.find(g => g.group.id === groupId);
      return { ...s, index: gi?.scene_index ?? 0, start: +m[2] };
    }).sort((a, b) => a.index - b.index);
    list.forEach((v, i) => { v.end = list[i + 1]?.start ?? null; });
    return list;
  }

  function playerTime() {
    const p = document.querySelector("video-js")?.player;
    if (p) return p.currentTime();
    const v = document.querySelector("video.vjs-tech, video");
    return v ? v.currentTime : 0;
  }

  function seek(sec) {
    const p = document.querySelector("video-js")?.player;
    if (p) { p.currentTime(sec); return; }
    const v = document.querySelector("video.vjs-tech, video");
    if (v) v.currentTime = sec;
  }

  let movieCache = {};
  async function groupMovie(group, refresh = false) {
    const url = movieUrlOf(group);
    if (!url) return null;
    if (!refresh && movieCache[group.id]) return movieCache[group.id];
    const src = (await availableSources()).find(x => x.role === "group" && x.available);
    if (!src) throw new Error("Install the \"StashWorkspace - Data18\" plugin to read this movie's scenes.");
    const m = await runTask("Workspace Group Info", { source: src.id, query: { movie_url: url, group_id: group.id, refresh } }, src.plugin);
    movieCache[group.id] = m;
    return m;
  }

  let timeTicker = null;

  async function renderOverview() {
    const s = readSession();
    if (!s || s.mode !== "group") return;
    writeSession({ ...s, targetId: null });
    const h = H();
    h.setError(""); h.setStatus("Loading group…"); h.steps(null); h.setFooter(null);
    h.target(s.originalId);
    fillPicker(null);
    try {
      const original = await loadScene(s.originalId);
      const group = original.groups.find(g => g.group.id === s.groupId).group;
      const vs = await virtualScenes(s.groupId);
      h.setStatus(vs.length ? "" : "Reading Data18…");
      let movie = null, movieErr = "";
      try { movie = await groupMovie(group); } catch (e) { movieErr = e.message; }
      h.setStatus("");
      drawOverview(original, group, vs, movie, movieErr);
    } catch (e) {
      h.setStatus(""); h.setError(e.message);
    }
  }

  function drawOverview(original, group, vs, movie, movieErr) {
    const h = H();
    const fileDur = original.files?.[0]?.duration ?? null;
    const d18 = movie?.scenes || [];
    const done = vs.filter(isDone).length;
    // The newest virtual scene is the "open" one: it runs until the next mark.
    const openIdx = Math.max(vs.length, 1);
    const finished = isClosed(group.id) || (d18.length ? vs.length >= d18.length : false);
    // Where Data18 says the next scene starts (or the open scene's lengths
    // added up), to jump close to the boundary.
    const cum = []; d18.reduce((t, x, i) => (cum[i] = t + (x.lengthSeconds || 0)), 0);
    const expectedEnd = d18.length && openIdx < d18.length
      ? (d18[openIdx].startSeconds ?? cum[openIdx - 1]) : null;

    const d18Rows = d18.map((x, i) => {
      const v = vs.find(y => y.index === x.sceneIndex);
      const state = v ? (isDone(v) ? `<span class="sw-ok">✓ complete</span>` : `<span class="sw-todo">created</span>`) : `<span class="sw-muted">not created</span>`;
      return `<tr><td>${x.sceneIndex}</td><td title="${esc(x.lengthText)}">${x.startSeconds != null ? `${fmt(x.startSeconds)}–${fmt(x.endSeconds)}` : esc(x.lengthText || fmt(x.lengthSeconds))}</td><td>${esc(x.performers.join(", "))}</td><td>${state}</td></tr>`;
    }).join("");

    const vsRows = vs.map(v => `
      <div class="sw-vs-row ${isDone(v) ? "sw-vs-done" : ""}">
        <span class="sw-vs-idx">${isDone(v) ? "✓" : "○"} <a href="/scenes/${v.id}" target="_blank" rel="noopener" title="Open this virtual scene in a new tab">Scene ${v.index} ↗</a></span>
        <span class="sw-vs-time">${fmt(v.start)} – ${v.end != null ? fmt(v.end) : fmt(fileDur)}</span>
        <span class="sw-vs-title" title="${esc(v.title)}">${esc(v.title)}</span>
        <button class="swp-btn swp-btn-secondary swp-btn-xs sw-vs-seek" data-t="${v.start}" type="button">▶</button>
        <button class="swp-btn ${isDone(v) ? "swp-btn-secondary" : "swp-btn-primary"} swp-btn-xs sw-vs-go" data-id="${v.id}" type="button">${isDone(v) ? "Review" : "Process"}</button>
      </div>`).join("");

    const allDone = vs.length && done === vs.length && (finished || !d18.length);
    h.content().innerHTML = `
      <div class="sw-overview">
        <div class="sw-h">${esc(group.name)} <span class="sw-muted">· file ${fmt(fileDur)}</span></div>
        ${movie ? `
          <div class="sw-d18">
            <div class="sw-d18-sum"><b>Data18:</b> ${d18.length} scenes · ${fmt(movie.totalSeconds)} total
              ${movie.fromCache ? `<button class="swp-btn swp-btn-secondary swp-btn-xs" id="sw-d18-refresh" type="button">Refresh</button>` : ""}
              <a href="${esc(movie.movieUrl)}" target="_blank" rel="noopener">open ↗</a></div>
            <table class="sw-table"><thead><tr><th>#</th><th>Time</th><th>Performers</th><th></th></tr></thead><tbody>${d18Rows}</tbody></table>
          </div>` : `<div class="sw-muted">${movieErr ? `Data18: ${esc(movieErr)}` : "This group has no data18.com/movies/ URL."}</div>`}

        ${allDone ? `<div class="swp-success sw-alldone">🎉 All ${vs.length} virtual scenes are complete. You're done with this group.</div>` : ""}

        ${!finished ? `
        <div class="sw-create">
          <div class="sw-sub">Create virtual scenes${d18.length ? ` (${vs.length} of ${d18.length} created)` : ""}</div>
          <p class="swp-hint">Scrub to where scene ${openIdx} ends and scene ${openIdx + 1} starts, then mark it.${d18.length ? ` The last scene runs to the end of the file, so ${d18.length} scenes need ${d18.length - 1} marks.` : ""} Player: <b id="sw-now">${fmt(playerTime())}</b></p>
          <div class="sw-create-btns">
            ${expectedEnd != null ? `<button class="swp-btn swp-btn-secondary" id="sw-jump" type="button" title="Where Data18 says scene ${openIdx + 1} starts">Jump to Data18's boundary (${fmt(expectedEnd)})</button>` : ""}
            <button class="swp-btn swp-btn-primary" id="sw-mark" type="button">Mark end of scene ${openIdx}</button>
            <button class="swp-btn swp-btn-secondary" id="sw-last" type="button">🏁 This is the last scene</button>
          </div>
        </div>` : ""}

        <div class="sw-sub">Virtual scenes · ${done} of ${vs.length} complete
          ${vs.length ? `<button class="swp-btn swp-btn-secondary swp-btn-xs" id="sw-undo" type="button" title="Deletes the newest virtual scene and its marker">Undo last</button>` : ""}</div>
        <div class="sw-vs">${vsRows || `<p class="sw-muted">None yet.</p>`}</div>
      </div>`;

    clearInterval(timeTicker);
    timeTicker = setInterval(() => {
      const el = document.getElementById("sw-now");
      if (!el) { clearInterval(timeTicker); return; }
      el.textContent = fmt(playerTime());
    }, 500);

    document.getElementById("sw-d18-refresh")?.addEventListener("click", async () => {
      try { await groupMovie(group, true); } catch (e) { h.setError(e.message); }
      renderOverview();
    });
    document.getElementById("sw-jump")?.addEventListener("click", () => seek(expectedEnd));
    document.getElementById("sw-mark")?.addEventListener("click", () => markEnd(original, group, vs, false));
    document.getElementById("sw-last")?.addEventListener("click", () => markEnd(original, group, vs, true));
    document.getElementById("sw-undo")?.addEventListener("click", () => undoLast(original, vs));
    h.content().querySelectorAll(".sw-vs-seek").forEach(b => b.onclick = () => seek(+b.dataset.t));
    h.content().querySelectorAll(".sw-vs-go").forEach(b => b.onclick = () => processVirtual(b.dataset.id));
  }

  async function virtualTagId() {
    const d = await gql(`query($n: String!) { findTags(tag_filter: { name: { value: $n, modifier: EQUALS } }, filter: { per_page: 1 }) { tags { id } } }`, { n: "zzz-virtual" });
    if (d.findTags.tags[0]) return d.findTags.tags[0].id;
    return (await gql(`mutation { tagCreate(input: { name: "zzz-virtual" }) { id } }`)).tagCreate.id;
  }

  // Same records Marker Scenes' "Mark end of scene" makes.
  async function createVirtual(original, group, index, start, tagId, tpl = DEFAULT_TEMPLATE) {
    await gql(`mutation($i: SceneMarkerCreateInput!) { sceneMarkerCreate(input: $i) { id } }`,
      { i: { scene_id: original.id, title: `Scene ${index}`, seconds: start, primary_tag_id: tagId } });
    const input = {
      title: virtualTitle(tpl, group.name, index),
      urls: [`${location.origin}/scenes/${original.id}?t=${start}`],
      organized: false,
      groups: [{ group_id: group.id, scene_index: index }],
    };
    if (original.studio) input.studio_id = original.studio.id;
    await gql(`mutation($i: SceneCreateInput!) { sceneCreate(input: $i) { id } }`, { i: input });
    if (index === 1) {
      const others = (original.groups || []).filter(g => g.group.id !== group.id)
        .map(g => ({ group_id: g.group.id, scene_index: g.scene_index }));
      await gql(`mutation($i: SceneUpdateInput!) { sceneUpdate(input: $i) { id } }`,
        { i: { id: original.id, groups: [...others, { group_id: group.id, scene_index: 99 }] } });
    }
  }

  // "Mark end of scene N" at time t: scene N ends and scene N+1 starts at t
  // (scene 1, starting at 0, is created with the first mark). "This is the
  // last scene" does the same and stops: the new scene runs to the end.
  async function markEnd(original, group, vs, isLast) {
    const h = H();
    const t = Math.floor(playerTime());
    const openStart = vs.length ? vs[vs.length - 1].start : 0;
    if (t <= openStart) { h.setError(`Move the player past ${fmt(openStart)}, where scene ${Math.max(vs.length, 1)} starts.`); return; }
    h.setError(""); setBusy(true); h.setStatus("Creating virtual scene…");
    try {
      const tagId = await virtualTagId();
      const tpl = (await readSettings()).virtualTitleTemplate;
      if (!vs.length) await createVirtual(original, group, 1, 0, tagId, tpl);
      await createVirtual(original, group, Math.max(vs.length, 1) + 1, t, tagId, tpl);
      setClosed(group.id, isLast);
    } catch (e) { h.setError(e.message); }
    finally { setBusy(false); h.setStatus(""); renderOverview(); }
  }

  const closedKey = gid => `stashworkspace.closed.${gid}`;
  const isClosed = gid => { try { return localStorage.getItem(closedKey(gid)) === "1"; } catch (_) { return false; } };
  const setClosed = (gid, on) => { try { on ? localStorage.setItem(closedKey(gid), "1") : localStorage.removeItem(closedKey(gid)); } catch (_) {} };

  async function undoLast(original, vs) {
    const v = vs[vs.length - 1];
    if (!v) return;
    const h = H();
    setBusy(true); h.setStatus(`Removing Scene ${v.index}…`);
    setClosed(original.groups.find(g => g.scene_index === 99)?.group.id, false);
    try {
      const d = await gql(`query($id: ID!) { findScene(id: $id) { scene_markers { id seconds primary_tag { name } } } }`, { id: original.id });
      const marker = d.findScene.scene_markers.find(m => m.primary_tag?.name === "zzz-virtual" && Math.floor(m.seconds) === v.start);
      if (marker) await gql(`mutation($id: ID!) { sceneMarkerDestroy(id: $id) }`, { id: marker.id });
      await gql(`mutation($id: ID!) { sceneDestroy(input: { id: $id }) }`, { id: v.id });
    } catch (e) { h.setError(e.message); }
    finally { setBusy(false); h.setStatus(""); renderOverview(); }
  }

  // ── Processing one scene: gather sources, then apply ───────────────────────

  function processVirtual(id) {
    const s = readSession();
    writeSession({ ...s, targetId: id });
    openPanel(id, () => renderSources(id));
  }

  let sourcesList = null;
  // Every enabled plugin with a "Workspace Sources" task adds its sources.
  async function availableSources() {
    if (sourcesList) return sourcesList;
    const d = await gql(`{ plugins { id enabled tasks { name } } }`);
    const plugins = d.plugins.filter(p => p.enabled && (p.tasks || []).some(t => t.name === "Workspace Sources"));
    const order = { group: 0, box: 1, store: 2 };
    const list = [];
    for (const p of plugins) {
      try {
        const srcs = await runTask("Workspace Sources", {}, p.id);
        srcs.forEach(x => list.push({ ...x, plugin: p.id }));
      } catch (e) { console.warn(`[StashWorkspace] ${p.id}: ${e.message}`); }
    }
    sourcesList = list.sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9));
    return sourcesList;
  }
  const srcInfo = id => work?.srcs.find(s => s.id === id);
  const roleOf = id => srcInfo(id)?.role;

  // What we know about the scene, for the sources to search with.
  function baseQuery(scene) {
    const gi = (scene.groups || []).find(g => movieUrlOf(g.group) && g.scene_index !== 99)
      || (scene.groups || [])[0];
    return {
      title: scene.title || "",
      studio: scene.studio?.name || "",
      performers: (scene.performers || []).map(p => p.name),
      urls: scene.urls || [],
      group_id: gi?.group.id || "",
      group_urls: gi?.group.urls || [],
      scene_index: gi && gi.scene_index !== 99 ? gi.scene_index : null,
      filename: scene.files?.[0]?.basename || "",
      phash: (scene.files?.[0]?.fingerprints || []).find(f => f.type === "phash")?.value || "",
    };
  }

  // Per-scene working state: what each source returned and what is picked.
  let work = null;

  async function renderSources(sceneId) {
    const h = H();
    h.setError(""); h.steps(null); h.setFooter(null);
    h.setStatus("Loading scene…");
    try {
      const scene = await loadScene(sceneId);
      const srcs = await availableSources();
      work = { sceneId, scene, query: baseQuery(scene), srcs, results: {}, picked: {}, errors: {}, notes: {} };
      h.setStatus("");
      drawSources();
      // Group sources first (Data18 knows the performers), then stores (known
      // stores only; their Search button also checks the store directories),
      // then stash-boxes with what those found.
      const auto = work.srcs.filter(x => x.available && x.auto !== false);
      for (const x of auto.filter(x => x.role === "group")) {
        if (work.query.scene_index || (work.query.urls || []).some(u => u.includes("data18.com/scenes/"))) await searchSource(x.id);
      }
      for (const x of auto.filter(x => x.role === "store")) {
        if (work.query.filename || work.query.performers.length) await searchSource(x.id, { auto: true });
      }
      for (const x of auto.filter(x => x.role === "box")) await searchSource(x.id, { auto: true });
    } catch (e) { h.setStatus(""); h.setError(e.message); }
  }

  const autoBoxes = () => work.srcs.filter(x => x.available && x.auto !== false && x.role === "box");

  // The pick the other sources should search with: a group source (Data18),
  // else a store clip.
  const reference = () => {
    const picks = Object.entries(work.picked).filter(([, r]) => r);
    return (picks.find(([id]) => roleOf(id) === "group") || picks.find(([id]) => roleOf(id) === "store") || [])[1] || null;
  };

  function queryFor(sourceId, extra = {}) {
    const q = { ...work.query, ...extra };
    const ref = reference();
    if (ref && roleOf(sourceId) === "box") {
      q.studio = ref.studioName || q.studio;
      if (ref.scraped.performers?.length) q.performers = ref.scraped.performers;
      q.title = ref.scraped.title || q.title;
      // Store studios are performer names, so search performer + title instead.
      if (roleOf(ref.source) === "store" && !q.term) q.term = [ref.scraped.performers?.[0] || ref.studioName, ref.scraped.title].filter(Boolean).join(" ");
    }
    if (extra.term || extra.remote_id) delete q.phash; // you searched for something specific
    return q;
  }

  async function searchSource(sourceId, extra = {}) {
    if (!work) return;
    const mine = work;
    mine.errors[sourceId] = "";
    mine.notes[sourceId] = [];
    mine.results[sourceId] = "loading";
    drawSources();
    try {
      const out = await runTask("Workspace Search", { source: sourceId, query: queryFor(sourceId, extra) }, srcInfo(sourceId).plugin);
      if (work !== mine) return;
      mine.results[sourceId] = out.records;
      mine.notes[sourceId] = out.notes || [];
      mine.picked[sourceId] = autoPick(sourceId, out.records) || null;
    } catch (e) {
      if (work !== mine) return;
      mine.results[sourceId] = [];
      mine.errors[sourceId] = e.message;
    }
    drawSources();
  }

  // Word-pair overlap of two titles, 0..1 ("Bikini Snap and Pay" vs "Bikini Snap & Pay").
  function similar(a, b) {
    const grams = t => { const x = String(t || "").toLowerCase().replace(/[^a-z0-9]/g, ""); const g = new Set(); for (let i = 0; i < x.length - 1; i++) g.add(x.slice(i, i + 2)); return g; };
    const A = grams(a), B = grams(b);
    if (!A.size || !B.size) return 0;
    let n = 0; A.forEach(g => { if (B.has(g)) n++; });
    return (2 * n) / (A.size + B.size);
  }

  // Preselect only what is clearly this scene; otherwise you choose.
  function autoPick(sourceId, records) {
    if (!records.length) return null;
    const role = roleOf(sourceId);
    if (role === "group") return records[0];
    if (records[0].matchType === "fingerprint" && records.length === 1) return records[0];
    const ref = reference();
    const fileTitle = (work.query.filename || "").replace(/\.[^.]+$/, "").split(" - ").slice(1).join(" - ") || work.query.title;
    if (role === "store") {
      const best = records.map(r => ({ r, s: similar(r.scraped.title, fileTitle) })).sort((a, b) => b.s - a.s)[0];
      return best && best.s >= 0.8 ? best.r : null;
    }
    if (!ref) return null;
    const want = new Set((ref.scraped.performers || []).map(n => n.toLowerCase()));
    const scored = records.map(r => {
      const got = (r.scraped.performers || []).map(n => n.toLowerCase());
      const overlap = got.filter(n => want.has(n)).length;
      const sameDate = ref.scraped.date && r.scraped.date === ref.scraped.date;
      const title = similar(r.scraped.title, ref.scraped.title) >= 0.8;
      return { r, score: overlap * 2 + (sameDate ? 3 : 0) + (want.size && overlap === want.size ? 2 : 0) + (title ? 4 : 0) };
    }).sort((a, b) => b.score - a.score);
    return scored[0] && scored[0].score >= 5 ? scored[0].r : null;
  }

  function recordCard(sourceId, r, i) {
    const picked = work.picked[sourceId] === r;
    const sc = r.scraped;
    return `
      <div class="sw-card ${picked ? "sw-card-picked" : ""}" data-src="${sourceId}" data-i="${i}">
        ${H().thumb(r.thumbnail, "sw-card-thumb")}
        <div class="sw-card-info">
          <div class="sw-card-title">${esc(sc.title || "(no title)")}${r.matchType === "fingerprint" ? ` <span class="sw-badge">fingerprint match</span>` : ""}</div>
          <div class="sw-card-sub">${esc([r.studioName, sc.date].filter(Boolean).join(" · "))}</div>
          <div class="sw-card-sub">${esc((sc.performers || []).join(", "))}</div>
          <div class="sw-card-sub"><a href="${esc(r.contentUrl)}" target="_blank" rel="noopener">${esc(r.sourceLabel)} ↗</a>${(sc.keywords || []).length ? ` · ${sc.keywords.length} tags` : ""}${r.needsScrape ? " · full details load when combined" : ""}</div>
        </div>
        <div class="sw-card-pick">${picked ? "✓" : ""}</div>
      </div>`;
  }

  function drawSources() {
    if (!work) return;
    const h = H();
    const v = work.scene;
    const gi = work.query.scene_index;
    const blocks = work.srcs.filter(s => s.available).map(src => {
      const res = work.results[src.id];
      const err = work.errors[src.id];
      let body;
      if (res === "loading") body = `<p class="sw-muted">Searching ${esc(src.label)}…</p>`;
      else if (res === undefined) body = `<p class="sw-muted">Not searched yet.</p>`;
      else if (!res.length) body = err ? `<p class="sw-muted">⚠ ${esc(err)}</p>` : ((work.notes[src.id] || []).length ? "" : `<p class="sw-muted">No results.</p>`);
      else body = res.map((r, i) => recordCard(src.id, r, i)).join("");
      if (res !== "loading") body = (work.notes[src.id] || []).map(n => `<p class="sw-note">${esc(n)}</p>`).join("") + body;
      const term = res && res !== "loading" && res[0]?.searchTerm;
      const searchRow = src.role === "group"
        ? `<input class="sw-input" id="sw-q-${src.id}" placeholder="data18.com/scenes/… URL" />`
        : src.role === "store"
        ? `<input class="sw-input" id="sw-q-${src.id}" placeholder="Store or clip URL, or title words" value="${esc(term || "")}" />`
        : `<input class="sw-input" id="sw-q-${src.id}" placeholder="Search terms or ${esc(src.label)} scene URL" value="${esc(term || "")}" />`;
      return `
        <div class="sw-src">
          <div class="sw-src-h">${esc(src.label)}
            ${work.picked[src.id] ? `<button class="swp-btn swp-btn-secondary swp-btn-xs sw-unpick" data-src="${src.id}" type="button">Use none</button>` : ""}
          </div>
          <div class="sw-src-search">${searchRow}<button class="swp-btn swp-btn-secondary swp-btn-xs sw-go" data-src="${src.id}" type="button">Search</button></div>
          ${body}
        </div>`;
    }).join("");

    const ready = Object.values(work.picked).some(Boolean);
    h.content().innerHTML = `
      <div class="sw-scene-h">${esc(v.title || `Scene ${v.id}`)}${gi ? ` <span class="sw-muted">· scene ${gi} of its group</span>` : ""}
        ${isDone(v) ? `<span class="sw-ok">✓ complete</span>` : ""}</div>
      <p class="swp-hint">Pick the result that is this scene in each source. Everything picked is combined on the next screen, where you choose what to apply.</p>
      ${blocks}`;
    h.setFooter(`<button id="sw-continue" class="swp-btn swp-btn-primary" ${ready ? "" : "disabled"}>Combine & review →</button>`);
    h.bindThumbs();

    h.content().querySelectorAll(".sw-card").forEach(c => c.onclick = e => {
      if (e.target.closest("a")) return;
      const src = c.dataset.src;
      const r = work.results[src][+c.dataset.i];
      work.picked[src] = work.picked[src] === r ? null : r;
      drawSources();
      // A new Data18 or store pick changes what the stash-boxes should look for.
      if (roleOf(src) !== "box" && work.picked[src]) autoBoxes().filter(b => !work.picked[b.id]).forEach(b => searchSource(b.id, { auto: true }));
    });
    h.content().querySelectorAll(".sw-unpick").forEach(b => b.onclick = () => { work.picked[b.dataset.src] = null; drawSources(); });
    h.content().querySelectorAll(".sw-go").forEach(b => b.onclick = () => {
      const val = document.getElementById(`sw-q-${b.dataset.src}`).value.trim();
      const src = b.dataset.src;
      if (roleOf(src) === "group") searchSource(src, val ? { data18_scene_url: val } : {});
      else if (roleOf(src) === "store") searchSource(src, /^https?:/i.test(val) ? { store_url: val } : (val ? { term: val } : {}));
      else {
        const id = val.match(/\/scenes\/([0-9a-f-]{8,})/i)?.[1] || (/^[0-9a-f-]{36}$/i.test(val) ? val : null);
        searchSource(src, id ? { remote_id: id } : { term: val });
      }
    });
    h.content().querySelectorAll(".sw-input").forEach(inp => inp.onkeydown = e => {
      if (e.key === "Enter") inp.nextElementSibling.click();
    });
    document.getElementById("sw-continue").onclick = () => combineAndApply();
  }

  // One record from everything picked. A stash-box pick leads (it carries the
  // stash_id and curated tags); other sources fill what it lacks; tags and
  // URLs are pooled from all of them.
  function combine() {
    const picks = Object.entries(work.picked).filter(([, r]) => r).map(([, r]) => r);
    const lead = picks.find(r => r.remoteSiteId) || picks[0];
    const rest = picks.filter(r => r !== lead);
    const sc = { ...lead.scraped };
    const from = { title: lead.sourceLabel, date: lead.sourceLabel, description: lead.sourceLabel, performers: lead.sourceLabel, studio: lead.sourceLabel, cover: lead.sourceLabel };
    let studioName = lead.studioName, thumbnail = lead.thumbnail;
    for (const r of rest) {
      for (const f of ["title", "date", "description"]) {
        if (!sc[f] && r.scraped[f]) { sc[f] = r.scraped[f]; from[f] = r.sourceLabel; }
      }
      if (!(sc.performers || []).length && (r.scraped.performers || []).length) { sc.performers = r.scraped.performers; from.performers = r.sourceLabel; }
      if (!studioName && r.studioName) { studioName = r.studioName; from.studio = r.sourceLabel; }
      if (!thumbnail && r.thumbnail) { thumbnail = r.thumbnail; from.cover = r.sourceLabel; }
    }
    const pool = (key) => {
      const seen = new Set(), out = [];
      for (const r of picks) for (const x of (r.scraped[key] || [])) {
        const k = String(x).toLowerCase().replace(/[^a-z0-9]/g, "");
        if (k && !seen.has(k)) { seen.add(k); out.push(x); }
      }
      return out;
    };
    sc.keywords = pool("keywords");
    sc.performerGenders = Object.assign({}, ...picks.map(r => r.scraped.performerGenders || {}));
    sc.urls = [...new Set(picks.flatMap(r => [r.contentUrl, ...(r.scraped.urls || [])]).filter(Boolean))];
    return {
      source: lead.source, sourceLabel: picks.map(r => r.sourceLabel).join(" + "),
      remoteSiteId: lead.remoteSiteId, endpoint: lead.endpoint,
      stashIds: picks.filter(r => r.remoteSiteId && r.endpoint).map(r => ({ stash_id: r.remoteSiteId, endpoint: r.endpoint })),
      contentUrl: lead.contentUrl, thumbnail, studioName, scraped: sc, fieldSources: from,
      studioCandidates: rest.map(r => r.studioName).filter(Boolean),
    };
  }

  async function combineAndApply() {
    const h = H();
    const sceneId = work.sceneId;
    let record;
    try {
      for (const [src, r] of Object.entries(work.picked)) {
        if (!r?.needsScrape) continue;
        h.setStatus(`Reading the ${r.sourceLabel} clip page…`);
        const full = await runTask("Workspace Scrape", { source: src, record: r }, srcInfo(src).plugin);
        const list = work.results[src];
        if (Array.isArray(list)) list[list.indexOf(r)] = full;
        work.picked[src] = full;
      }
      record = combine();
      h.setStatus("Matching performers, studio and tags in Stash…");
      record = await runTask("Resolve", { record });
      h.setStatus("");
    } catch (e) { h.setStatus(""); h.setError(e.message); return; }
    await checkThenApply(sceneId, record, work);
  }

  async function checkThenApply(sceneId, record, saved) {
    const h = H();
    const scene = saved?.sceneId === sceneId ? saved.scene : await loadScene(sceneId);
    try {
      h.setStatus("Checking for duplicates…");
      const perfIds = (record.resolvedPerformers || []).filter(p => p.localId).map(p => p.localId);
      const phashes = (scene.files?.[0]?.fingerprints || []).filter(f => f.type === "phash").map(f => f.value);
      const d = await runTask("Duplicates", { title: record.scraped.title || "", performer_ids: perfIds, scene_id: sceneId,
        phashes, remote_site_id: record.remoteSiteId || "", endpoint: record.endpoint || "" });
      h.setStatus("");
      if (d.duplicates.length) { drawDuplicates(sceneId, record, d.duplicates, saved); return; }
    } catch (e) { h.setStatus(""); /* a failed check shouldn't block applying */ }
    openApply(sceneId, record, saved);
  }

  function drawDuplicates(sceneId, record, dupes, saved) {
    const h = H();
    h.content().innerHTML = `
      <div class="sw-dupes">
        <p class="sw-note">⚠ ${dupes.length === 1 ? "This looks like it may already be in Stash" : `${dupes.length} scenes in Stash look like this one`}:</p>
        ${dupes.map(d => `<div class="sw-card">
            ${H().thumb(d.paths?.screenshot, "sw-card-thumb")}
            <div class="sw-card-info"><div class="sw-card-title"><a href="/scenes/${d.id}" target="_blank" rel="noopener">${esc(d.title || `Scene ${d.id}`)}</a></div>
              <div class="sw-card-sub">${esc(d.matchReason)} · ${esc((d.performers || []).map(p => p.name).join(", "))}${d.date ? ` · ${esc(d.date)}` : ""}</div></div></div>`).join("")}
        <p class="swp-hint">Delete & Next removes this scene; Apply anyway continues.</p>
      </div>`;
    h.bindThumbs();
    h.setFooter(`<button id="sw-dupe-back" class="swp-btn swp-btn-secondary">← Back</button>
      <button id="sw-dupe-go" class="swp-btn swp-btn-primary">Apply anyway →</button>`);
    document.getElementById("sw-dupe-back").onclick = () => { if (saved) { work = saved; drawSources(); } else renderSources(sceneId); };
    document.getElementById("sw-dupe-go").onclick = () => openApply(sceneId, record, saved);
  }

  async function openApply(sceneId, record, saved) {
    const scene = saved?.sceneId === sceneId ? saved.scene : await loadScene(sceneId);
    const settings = await readSettings().catch(() => ({}));
    await SS().applyRecord(sceneId, record, {
      // Virtual scenes keep their group-style title ("Heatwave #2 - Scene 1")
      // when that setting is on; tick Title on the apply screen to override.
      skipFields: settings.keepVirtualTitles && isVirtual(scene) ? ["title"] : [],
      skipMale: settings.skipMalePerformers,
      // zzz-upload starts ticked when nothing came from stashdb.org (other
      // stash-boxes don't count), so the scene can be submitted there later.
      addZzzUploadTag: [...(record.stashIds || []), { endpoint: record.endpoint || "" }]
        .some(x => (x.endpoint || "").includes("stashdb.org")) ? undefined : true, // undefined: your default
      onBack: () => { if (saved) { work = saved; drawSources(); } else renderSources(sceneId); },
    });
  }

  // Tag by hand: the scene's own performers/studio, duplicate check, apply.
  async function manualTag(sceneId) {
    const h = H();
    try {
      h.setError("");
      const record = await SS().manualRecord(sceneId);
      await checkThenApply(sceneId, record, work?.sceneId === sceneId ? work : null);
    } catch (e) { h.setError(e.message); }
  }

  // After Apply: the scene is saved; Complete Scene moves on.
  function renderApplied(sceneId) {
    const h = H();
    h.steps(null); h.setStatus(""); h.setError("");
    h.content().innerHTML = `
      <div class="swp-success">✓ Saved to the scene.</div>
      <p class="swp-hint">Check the scene, then click <b>Complete Scene</b> to mark it done and go to the next one. You can also go back and apply more.</p>`;
    h.setFooter(`<button id="sw-again" class="swp-btn swp-btn-secondary">← Back to sources</button>
      <button id="sw-complete2" class="swp-btn swp-btn-primary">Complete Scene</button>`);
    document.getElementById("sw-again").onclick = () => (work && work.sceneId === sceneId ? drawSources() : renderSources(sceneId));
    document.getElementById("sw-complete2").onclick = () => completeScene(sceneId);
  }

  async function completeScene(sceneId) {
    const h = H();
    h.setError("");
    try {
      setBusy(true);
      await gql(`mutation($i: SceneUpdateInput!) { sceneUpdate(input: $i) { id } }`,
        { i: { id: sceneId, custom_fields: { partial: { [DONE_FIELD]: new Date().toISOString().slice(0, 10) } } } });
      await SS().remember?.(sceneId);
    } catch (e) { h.setError(`Could not mark the scene complete: ${e.message}`); return; }
    finally { setBusy(false); }

    const s = readSession();
    if (s?.mode === "group") {
      const vs = await virtualScenes(s.groupId);
      const next = vs.find(v => !isDone(v) && v.index > (vs.find(x => x.id === sceneId)?.index ?? 0)) || vs.find(v => !isDone(v));
      if (next) processVirtual(next.id);
      else openPanel(s.originalId, renderOverview); // overview shows "all complete"
    } else if (s?.mode === "scenes" && s.ids.length > 1) {
      moveQueue(1);
    } else {
      h.content().innerHTML = `<div class="swp-success">✓ Scene complete.</div>`;
      h.setFooter(null);
    }
  }

  // ── Settings tab ───────────────────────────────────────────────────────────

  async function renderSettings(_sceneId, h) {
    h.setError(""); h.setFooter(null);
    h.content().innerHTML = `<p class="swp-hint">Loading settings…</p>`;
    let st, srcs = [];
    try { st = await readSettings(); srcs = await availableSources(); } catch (e) { h.setError(e.message); return; }
    const plugins = [...new Set(srcs.map(x => x.plugin))];
    h.content().innerHTML = `
      <div class="sw-settings">
        <div class="sw-sub">Virtual scenes</div>
        <label class="sw-field">Title for new virtual scenes
          <input class="sw-input" id="sw-set-tpl" value="${esc(st.virtualTitleTemplate)}" placeholder="${esc(DEFAULT_TEMPLATE)}" />
          <span class="sw-muted">{group} = group name, {n} = scene number. Preview: <b id="sw-set-prev"></b></span>
        </label>
        <label class="swp-item-label"><input type="checkbox" id="sw-set-keep" ${st.keepVirtualTitles ? "checked" : ""} />
          <span>Keep that title when applying metadata (Title starts unticked on the apply screen)</span></label>
        <div class="sw-sub">Apply screen defaults</div>
        <label class="swp-item-label"><input type="checkbox" id="sw-set-male" ${st.skipMalePerformers ? "" : "checked"} />
          <span>Add male performers (when unticked, male performers start unticked)</span></label>
        <label class="swp-item-label"><input type="checkbox" id="sw-set-org" ${st.markOrganizedDefault ? "checked" : ""} /><span>Mark Organized</span></label>
        <label class="swp-item-label"><input type="checkbox" id="sw-set-zzz" ${st.addZzzUploadTagDefault ? "checked" : ""} />
          <span>Add zzz-upload even when the scene is on StashDB (it is always ticked when it isn't)</span></label>
        <div class="sw-sub">Sources</div>
        ${plugins.length ? plugins.map(p => `<div class="sw-src-plugin"><b>${esc(p)}</b>: ${srcs.filter(x => x.plugin === p).map(x => `${esc(x.label)} ${x.available ? "✓" : "✗"}`).join(", ")}</div>`).join("")
          : `<p class="sw-note">No source plugins installed. Install StashWorkspace - Data18, - Stash-box or - Store Sites.</p>`}
        <p class="sw-muted">Source settings (proxies) are under Settings → Plugins for each source plugin. Stash-boxes come from Settings → Metadata Providers.</p>
      </div>`;
    const tpl = document.getElementById("sw-set-tpl");
    const prev = () => { document.getElementById("sw-set-prev").textContent = virtualTitle(tpl.value.trim() || DEFAULT_TEMPLATE, "Heatwave #2", 1); };
    tpl.oninput = prev; prev();
    h.setFooter(`<button id="sw-set-save" class="swp-btn swp-btn-primary">Save settings</button>`);
    document.getElementById("sw-set-save").onclick = async () => {
      try {
        const cur = (await readSettings()).raw;
        await gql(`mutation C($id: ID!, $input: Map!) { configurePlugin(plugin_id: $id, input: $input) }`, { id: PLUGIN_ID, input: {
          ...cur,
          virtualTitleTemplate: tpl.value.trim() || DEFAULT_TEMPLATE,
          keepVirtualTitles: document.getElementById("sw-set-keep").checked,
          skipMalePerformers: !document.getElementById("sw-set-male").checked,
          markOrganizedDefault: document.getElementById("sw-set-org").checked,
          addZzzUploadTagDefault: document.getElementById("sw-set-zzz").checked,
        } });
        sourcesList = null; // pick up newly installed source plugins too
        h.setStatus("Saved."); setTimeout(() => h.setStatus(""), 1500);
      } catch (e) { h.setError(e.message); }
    };
  }

  const settingsTimer = setInterval(() => {
    if (!SS()) return;
    clearInterval(settingsTimer);
    SS().addTab({ id: "settings", label: "Settings", render: renderSettings });
  }, 300);

  // ── Buttons and page watching ──────────────────────────────────────────────

  function sceneButton() {
    const id = sceneIdOf(location.pathname);
    const existing = document.getElementById(SCENE_BTN_ID);
    if (!id) { existing?.remove(); return; }
    if (existing && existing.dataset.scene === id) return;
    existing?.remove();
    const target = document.querySelector(".scene-toolbar") || document.querySelector(".details-edit .buttons-container");
    if (!target) return;
    const b = document.createElement("button");
    b.id = SCENE_BTN_ID;
    b.dataset.scene = id;
    b.type = "button";
    b.className = "btn btn-primary";
    b.textContent = "Workspace";
    b.title = "Find and apply metadata for this scene (or this group's virtual scenes)";
    b.onclick = () => startFromScene(id).catch(e => window.alert(e.message));
    target.appendChild(b);
  }

  function listButton() {
    const existing = document.getElementById(LIST_BTN_ID);
    if (location.pathname !== "/scenes") { existing?.remove(); return; }
    const toolbar = document.querySelector(".filtered-list-toolbar");
    if (!toolbar || existing) return;
    const b = document.createElement("button");
    b.id = LIST_BTN_ID;
    b.type = "button";
    b.className = "btn btn-primary";
    b.textContent = "Workspace";
    b.title = "Work through the scenes on this page one at a time";
    b.onclick = e => {
      e.preventDefault();
      const ids = pageSceneIds();
      if (!ids.length) return;
      goQueue({ mode: "scenes", ids, i: 0, back: location.pathname + location.search });
    };
    toolbar.appendChild(b);
  }

  function tick() {
    sceneButton();
    listButton();
    if (!SS()) return;
    const s = readSession();
    const id = sceneIdOf(location.pathname);
    if (s?.mode === "scenes" && id && id === s.ids[s.i]) {
      if (openFor !== id) {
        openFor = id;
        loadScene(id).then(scene => {
          const group = groupOfOriginal(scene);
          if (group && s.ids.length === 1) return startFromScene(id);
          openPanel(id, () => renderSources(id));
        }).catch(() => { openFor = null; });
      }
    } else if (s?.mode === "group" && id === s.originalId) {
      if (openFor !== id) {
        openFor = id;
        if (s.targetId) processVirtual(s.targetId); else openPanel(id, renderOverview);
      }
    } else if (openFor && id !== openFor) {
      openFor = null;
      SS().close(); // browsed away; a scenes queue is kept for the Back button
    }
  }

  setInterval(tick, 500);
})();

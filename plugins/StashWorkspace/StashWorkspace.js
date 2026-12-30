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
      skipStartPage: !!c.skipStartPage,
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

  const NOT_MOVIE_FIELD = "workspace_not_movie";
  const FOLDER_FIELD = "workspace_folder";
  const MOVE_TO_FIELD = "workspace_move_to";  // folder picked before Review ("inbox" = leave it)   // a movie folder chosen at Set up movie (no year on the group)
  const SCENE_FIELDS = `id title date details urls organized custom_fields
    files { id path basename size duration fingerprints { type value } }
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
  // The movie sites a group can have a URL for. Order = who leads: Data18
  // (real start times, fills the main fields) before AEBN (scene lengths).
  // id = the source plugin's source id.
  const MOVIE_SITES = [
    { id: "data18", label: "Data18", movie: /data18\.com\/movies\//, scene: /data18\.com\/scenes\//, scenePlaceholder: "data18.com/scenes/… URL" },
    { id: "aebn", label: "AEBN", movie: /aebn\.com\/straight\/movies\//, scene: /aebn\.com\/straight\/movies\/\d+[^#]*#scene-\d+/, scenePlaceholder: "straight.aebn.com/…#scene-… URL" },
  ];
  const siteById = id => MOVIE_SITES.find(s => s.id === id);
  const siteOfUrl = u => MOVIE_SITES.find(s => s.movie.test(u || ""));
  const siteRank = id => { const i = MOVIE_SITES.findIndex(s => s.id === id); return i < 0 ? MOVIE_SITES.length : i; };
  const movieUrlFor = (g, siteId) => { const s = siteById(siteId); return s ? (g?.urls || []).find(u => s.movie.test(u)) || null : null; };
  const sceneUrlFor = (urls, siteId) => { const s = siteById(siteId); return s ? (urls || []).find(u => s.scene.test(u)) || null : null; };
  const movieUrlOf = g => { for (const s of MOVIE_SITES) { const u = movieUrlFor(g, s.id); if (u) return u; } return null; };
  const movieSourceLabel = s => ({ data18: "Data18", aebn: "AEBN", theporndb: "ThePornDB" })[s] || s;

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
    SS().setTabs?.(TABS, onTab);
    SS().setSettings?.(() => renderSettings(targetId, H()));
    reopening = true;
    const bar = SS().open(targetId, {
      onApplied: () => afterApply(targetId),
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
      pick.title = "Pick what to work on";
      pick.onchange = () => pick.value === "overview" ? renderOverview() : processVirtual(pick.value === "source" ? s.originalId : pick.value);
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
    // Complete Scene lives on the screen after Apply (and as "Complete without
    // changes" on the sources screen), so the toolbar has no second blue button.
    add("Tag manually", () => manualTag(readSession()?.targetId || targetId));
    add("Exit", exitWorkspace);
    drawMovesButton();
    checkMovesOnce();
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
    const original = await loadScene(s.originalId).catch(() => null);
    pick.innerHTML = `<option value="overview">Overview (${done}/${vs.length} complete)</option>` +
      `<option value="source">${isDone(original) ? "✓" : "○"} Source scene (the full movie)</option>` +
      vs.map(v => `<option value="${v.id}">${isDone(v) ? "✓" : "○"} Scene ${v.index} · ${esc(fmt(v.start))}</option>`).join("");
    pick.value = targetId === s.originalId ? "source" : (vs.some(v => v.id === targetId) ? targetId : "overview");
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

  // Group mode on this scene: it is the group's full movie (the source of
  // its virtual scenes). Data18 isn't needed; without it you mark by hand.
  function startGroup(sceneId, groupId) {
    writeSession({ mode: "group", originalId: sceneId, groupId, targetId: null });
    openFor = sceneId;
    openPanel(sceneId, renderOverview);
  }

  // Where a scene opens: a group's movie → Virtual Scenes; a virtual scene
  // → Search & Scrape; anything else → Start (or Search & Scrape when the
  // Start page is switched off).
  async function firstScreen(scene) {
    if (isVirtual(scene)) return () => renderSources(scene.id);
    if (needsRename(scene)) return () => renderRename(scene.id);   // even with "skip Start page"
    const st = await readSettings().catch(() => ({}));
    // An inbox file with no group may be a movie to set up: show Start even when it's switched off.
    const inbox = String(st.raw?.inboxPath || "/inbox").replace(/\/+$/, "") + "/";
    if (!(scene.groups || []).length && !(scene.custom_fields || {})[NOT_MOVIE_FIELD]
        && (scene.files?.[0]?.path || "").startsWith(inbox)) return () => renderStart(scene.id);
    return st.skipStartPage ? () => renderSources(scene.id) : () => renderStart(scene.id);
  }

  async function startFromScene(sceneId) {
    const scene = await loadScene(sceneId);
    const group = groupOfOriginal(scene);
    if (group && !needsRename(scene)) {
      startGroup(sceneId, group.id);
    } else {
      writeSession({ mode: "scenes", ids: [sceneId], i: 0, back: null });
      openFor = sceneId;
      openPanel(sceneId, await firstScreen(scene));
    }
  }

  // ── Tabs: Start · Virtual Scenes · Search & Scrape · Tagging · Review ──────

  const TABS = [
    { id: "start", label: "Start", title: "Choose how to process this scene" },
    { id: "virtual", label: "Virtual Scenes", title: "Split a full movie into virtual scenes" },
    { id: "search", label: "Search & Scrape", title: "Find this scene in the sources" },
    { id: "tagging", label: "Tagging", title: "Compare and apply metadata" },
    { id: "review", label: "Review", title: "What the scene has now; Complete Scene" },
  ];

  // The scene the tabs act on: the picked virtual scene (or the source scene)
  // in group mode, else the queue's current scene.
  function currentTarget() {
    const s = readSession();
    if (!s) return openFor;
    if (s.mode === "group") return s.targetId || s.originalId;
    return s.ids?.[s.i] || openFor;
  }

  function onTab(id) {
    const t = currentTarget();
    if (!t) return;
    if (id === "start") renderStart(t);
    else if (id === "virtual") openVirtualTab(t);
    else if (id === "search") renderSources(t);
    else if (id === "tagging") openTagging(t);
    else if (id === "review") renderApplied(t, { review: true });
  }

  const markTab = id => SS().activeTab?.(id);

  // Virtual Scenes tab: the group overview, or the way into it.
  async function openVirtualTab(t) {
    const s = readSession();
    if (s?.mode === "group") { renderOverview(); return; }
    const scene = await loadScene(t);
    const group = groupOfOriginal(scene);
    if (group) { startGroup(t, group.id); return; }
    renderStart(t, { focus: "virtual" });
  }

  // Tagging tab: the last apply screen for this scene, else the combined
  // search picks, else tagging by hand.
  function openTagging(t) {
    if (lastApply?.sceneId === t) { openApply(lastApply.sceneId, lastApply.record, lastApply.saved); return; }
    if (work?.sceneId === t && Object.values(work.picked).some(Boolean)) { combineAndApply(); return; }
    manualTag(t);
  }

  // ── Start page ─────────────────────────────────────────────────────────────

  async function renderStart(sceneId, opts = {}) {
    const h = H();
    markTab("start");
    h.setError(""); h.setStatus(""); h.steps(null); h.setFooter(null);
    let scene;
    try { scene = await loadScene(sceneId); } catch (e) { h.setError(e.message); return; }
    const st = await readSettings().catch(() => ({}));
    const hasFile = (scene.files || []).length > 0;
    const groups = (scene.groups || []).filter(g => g.scene_index !== 99);
    const why = needsRename(scene)
      ? "This movie's file name doesn't end in #<number> yet. Rename it (or keep the name), then the workspace opens the movie's virtual scenes."
      : isVirtual(scene)
      ? "This is a virtual scene, so the next step is usually finding it in the sources."
      : !hasFile ? "This scene has no file, so it can't be split into virtual scenes."
      : !(scene.groups || []).length && hasFile ? "This scene isn't in a group. If its file is a full movie, use Set up movie; otherwise it's processed as a single scene."
      : !groups.length ? "This scene isn't in a group, so the workspace treats it as a single scene. To split a full movie into virtual scenes, add the scene to a group (the movie) first."
      : `This scene is in ${groups.length === 1 ? "a group" : "groups"} without a Data18 or AEBN movie URL, so the workspace can't tell whether it's a full movie or one scene.`;
    const canVirtual = hasFile && !isVirtual(scene) && groups.length;
    const noGroup = !(scene.groups || []).length;
    const inInbox = hasFile && under(scene.files[0].path, (await moveSettings()).inbox);
    const canMovie = hasFile && !isVirtual(scene) && noGroup;
    // Already in a group: offer to re-scrape it from Data18 / AEBN (movie's own group first).
    const movieGroups = isVirtual(scene) ? [] : [...(scene.groups || [])].sort((a, b) => (b.scene_index === 99) - (a.scene_index === 99));
    h.content().innerHTML = `
      <div class="sw-start">
        <div class="sw-h">How do you want to process this scene?</div>
        ${inInbox ? `<p class="sw-move-early">📁 This file is in the inbox. <button type="button" class="swp-btn swp-btn-secondary swp-btn-xs" id="sw-move-now">Move it to the library…</button>
          <span class="sw-muted">or later, at Complete Scene</span></p>` : ""}
        <p class="swp-hint">${esc(why)}</p>
        ${canMovie ? `<button type="button" class="sw-choice" id="sw-go-movie"><b>🎞 Set up movie</b><span>Find it on Data18 or AEBN, then create its group and add this scene to the group.</span></button>` : ""}
        ${movieGroups.length ? `<div class="sw-choice">
          <b>🎞 Movie</b>
          <span>This scene is in ${movieGroups.length === 1 ? "the group" : "these groups"} below. Re-scrape from Data18 or AEBN to compare the group with what they have now, and pick what to update.</span>
          <div class="sw-choice-groups">${movieGroups.map(g => `<button type="button" class="swp-btn swp-btn-secondary swp-btn-xs sw-go-rescrape" data-group="${g.group.id}">Re-scrape “${esc(g.group.name)}”${g.scene_index === 99 ? " (movie)" : ""}</button>`).join("")}</div>
        </div>` : ""}
        <button type="button" class="sw-choice" id="sw-go-search"><b>🔎 Search & Scrape</b><span>Find this scene on StashDB, ThePornDB, Data18, AEBN and the store sites, then review and apply.</span></button>
        <div class="sw-choice ${canVirtual ? "" : "sw-choice-off"} ${opts.focus === "virtual" ? "sw-choice-focus" : ""}">
          <b>🎬 Create virtual scenes</b>
          <span>${canVirtual ? "This file is a full movie: split it into one virtual scene per scene."
            : isVirtual(scene) ? "Not available for a virtual scene." : !hasFile ? "Needs a scene with a file." : "Add the scene to a group (the movie) first."}</span>
          ${canVirtual ? `<div class="sw-choice-groups">${groups.map(g => `<button type="button" class="swp-btn swp-btn-secondary swp-btn-xs sw-go-virtual" data-group="${g.group.id}">in “${esc(g.group.name)}”</button>`).join("")}</div>
            <span class="sw-muted">Tip: add the group's Data18 or AEBN movie URL to get its scene list and times; without it you mark the scenes by hand.</span>` : ""}
        </div>
        <button type="button" class="sw-choice" id="sw-go-manual"><b>✏️ Tag manually</b><span>Go straight to tagging with what the scene has now.</span></button>
        <label class="swp-item-label sw-start-skip"><input type="checkbox" id="sw-start-skip" ${st.skipStartPage ? "checked" : ""} />
          <span>Do not show this again (start on Search & Scrape; turn it back on in ⚙ Settings)</span></label>
      </div>`;
    document.getElementById("sw-go-movie")?.addEventListener("click", () => renderMovieSetup(sceneId));
    h.content().querySelectorAll(".sw-go-rescrape").forEach(b => b.onclick = () => renderMovieSetup(sceneId, { groupId: b.dataset.group }));
    document.getElementById("sw-move-now")?.addEventListener("click", () => moveNow(sceneId, () => renderStart(sceneId)));
    document.getElementById("sw-go-search").onclick = () => renderSources(sceneId);
    document.getElementById("sw-go-manual").onclick = () => manualTag(sceneId);
    h.content().querySelectorAll(".sw-go-virtual").forEach(b => b.onclick = () => startGroup(sceneId, b.dataset.group));
    document.getElementById("sw-start-skip").onchange = async e => {
      try {
        const cur = (await readSettings()).raw;
        await gql(`mutation C($id: ID!, $input: Map!) { configurePlugin(plugin_id: $id, input: $input) }`,
          { id: PLUGIN_ID, input: { ...cur, skipStartPage: e.target.checked } });
      } catch (err) { h.setError(err.message); }
    };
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
    // Virtual scenes, plus real scenes that took a virtual scene's place
    // ("Substitute current with duplicate"); those keep the slot's start
    // time in the custom field workspace_slot_start.
    const slotStart = s => (s.custom_fields || {}).workspace_slot_start;
    const list = d.findScenes.scenes.filter(s => isVirtual(s) || slotStart(s) != null).map(s => {
      const gi = s.groups.find(g => g.group.id === groupId);
      if (!isVirtual(s)) return { ...s, index: gi?.scene_index ?? 0, start: +slotStart(s), substitute: true };
      const m = s.urls.find(u => VIRTUAL_URL.test(u)).match(VIRTUAL_URL);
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
  // The group's movie from the first of its sites that gives start times:
  // Data18's, else AEBN's (its scene lengths added up, so `estimated`).
  // siteId limits it to one site.
  async function groupMovie(group, refresh = false, siteId = null) {
    const sites = MOVIE_SITES.filter(s => (!siteId || s.id === siteId) && movieUrlFor(group, s.id));
    if (!sites.length) return null;
    const srcs = await availableSources();
    const timed = m => (m.scenes || []).some(s => s.startSeconds != null);
    let untimed = null, firstErr = null;
    for (const site of sites) {
      const key = `${group.id}:${site.id}`;
      let m = !refresh && movieCache[key];
      if (!m) {
        const src = srcs.find(x => x.id === site.id && x.role === "group" && x.available);
        if (!src) { firstErr = firstErr || new Error(`Install the "StashWorkspace - ${site.label}" plugin to read this movie's scenes.`); continue; }
        try {
          const out = await runTask("Workspace Group Info", { source: src.id, query: { movie_url: movieUrlFor(group, site.id), group_urls: group.urls || [], group_id: group.id, refresh } }, src.plugin);
          m = movieCache[key] = { ...out, sourceLabel: site.label };
        } catch (e) { firstErr = firstErr || e; continue; }
      }
      if (sites.length === 1 || timed(m)) return m;
      untimed = untimed || m;
    }
    if (untimed) return untimed;
    throw firstErr;
  }

  let timeTicker = null;

  async function renderOverview() {
    const s = readSession();
    if (!s || s.mode !== "group") return;
    markTab("virtual");
    writeSession({ ...s, targetId: null });
    const h = H();
    h.setError(""); h.setStatus("Loading group…"); h.steps(null); h.setFooter(null);
    h.target(s.originalId);
    fillPicker(null);
    try {
      const original = await loadScene(s.originalId);
      const group = original.groups.find(g => g.group.id === s.groupId).group;
      const vs = await virtualScenes(s.groupId);
      const marks = await boundaryMarks(original.id);
      h.setStatus(vs.length ? "" : "Reading the movie…");
      let movie = null, movieErr = "";
      try { movie = await groupMovie(group); } catch (e) { movieErr = e.message; }
      h.setStatus("");
      drawOverview(original, group, vs, movie, movieErr, marks);
    } catch (e) {
      h.setStatus(""); h.setError(e.message);
    }
  }

  // zzz-virtual markers on the original, oldest first: each is where a
  // virtual scene starts. A marker with no scene yet is the start of the
  // scene being marked (its end is the next mark).
  async function boundaryMarks(originalId) {
    const d = await gql(`query($id: ID!) { findScene(id: $id) { scene_markers { id seconds primary_tag { name } } } }`, { id: originalId });
    return d.findScene.scene_markers.filter(m => m.primary_tag?.name === "zzz-virtual")
      .map(m => ({ id: m.id, seconds: Math.floor(m.seconds) })).sort((x, y) => x.seconds - y.seconds);
  }

  // Where the next virtual scene starts: the newest mark after the last
  // virtual scene, or 0 when nothing is marked yet; null when the last
  // scene already runs to the end of the file.
  function openStartOf(vs, marks) {
    const lastStart = vs.length ? vs[vs.length - 1].start : -1;
    const pending = marks.filter(m => m.seconds > lastStart);
    if (pending.length) return pending[pending.length - 1].seconds;
    return vs.length ? null : 0;
  }

  function drawOverview(original, group, vs, movie, movieErr, marks = []) {
    const h = H();
    const fileDur = original.files?.[0]?.duration ?? null;
    const d18 = movie?.scenes || [];
    const est = !!movie?.estimated, lbl = movie?.sourceLabel || "Data18", tilde = est ? "≈" : "";
    const done = vs.filter(isDone).length;
    const n = vs.length + 1;                       // the scene being marked
    // A scene ends at the next virtual scene or the next mark, whichever is first.
    vs.forEach(v => {
      const nextMark = marks.find(m => m.seconds > v.start)?.seconds;
      if (nextMark != null && (v.end == null || nextMark < v.end)) v.end = nextMark;
    });
    const openStart = openStartOf(vs, marks);
    const finished = isClosed(group.id) || openStart === null || (d18.length ? vs.length >= d18.length : false);
    const isLastByCount = d18.length && n === d18.length;
    // Data18's boundary after scene n is where it says scene n+1 starts; its
    // "end" of scene n is a few seconds earlier (titles, transitions).
    const next18 = d18.length && n < d18.length ? d18[n] : null;
    const cur18 = d18.length ? d18[n - 1] : null;
    const jumpTo = next18?.startSeconds ?? null;

    const d18Rows = d18.map(x => {
      const v = vs.find(y => y.index === x.sceneIndex);
      const state = v ? (isDone(v) ? `<span class="sw-ok">✓ complete</span>` : `<span class="sw-todo">created</span>`) : `<span class="sw-muted">not created</span>`;
      return `<tr><td>${x.sceneIndex}</td><td title="${esc(x.lengthText)}">${x.startSeconds != null ? `${tilde}${fmt(x.startSeconds)}–${tilde}${fmt(x.endSeconds)}` : esc(x.lengthText || fmt(x.lengthSeconds))}</td><td>${esc(x.performers.join(", "))}</td><td>${state}</td></tr>`;
    }).join("");

    const vsRows = vs.map(v => `
      <div class="sw-vs-row ${isDone(v) ? "sw-vs-done" : ""}">
        <span class="sw-vs-idx">${isDone(v) ? "✓" : "○"} <a href="/scenes/${v.id}" target="_blank" rel="noopener" title="Open this virtual scene in a new tab">Scene ${v.index} ↗</a></span>
        <span class="sw-vs-time">${fmt(v.start)} – ${v.end != null ? fmt(v.end) : fmt(fileDur)}</span>
        <span class="sw-vs-title" title="${esc(v.title)}">${v.substitute ? `<span class="sw-badge" title="A real scene stands in for this virtual scene">real scene</span> ` : ""}${esc(v.title)}</span>
        <button class="swp-btn swp-btn-secondary swp-btn-xs sw-vs-cover" data-id="${v.id}" type="button" title="Set this scene's cover from the player's current frame">📷</button>
        <button class="swp-btn swp-btn-secondary swp-btn-xs sw-vs-seek" data-t="${v.start}" type="button" title="Play from this scene's start">▶</button>
        <button class="swp-btn ${isDone(v) ? "swp-btn-secondary" : "swp-btn-primary"} swp-btn-xs sw-vs-go" data-id="${v.id}" type="button">${isDone(v) ? "Review" : "Process"}</button>
      </div>`).join("") + (!finished ? `
      <div class="sw-vs-row sw-vs-open">
        <span class="sw-vs-idx">… Scene ${n}</span>
        <span class="sw-vs-time">${fmt(openStart)} – ?</span>
        <span class="sw-vs-title sw-muted">being marked, not created yet</span>
      </div>` : "");

    const allDone = vs.length && done === vs.length && finished;
    h.content().innerHTML = `
      <div class="sw-overview">
        <div class="sw-h">${esc(group.name)} <span class="sw-muted">· file ${fmt(fileDur)}</span></div>
        ${movie ? `
          <div class="sw-d18">
            <div class="sw-d18-sum"><b>${esc(lbl)}:</b> ${d18.length} scenes · ${fmt(movie.totalSeconds)} total${est ? ` <span class="sw-muted" title="${esc(lbl)} gives no start times: each scene's start is the earlier scenes' lengths added up">· times are estimates</span>` : ""}
              ${movie.fromCache ? `<button class="swp-btn swp-btn-secondary swp-btn-xs" id="sw-d18-refresh" type="button">Refresh</button>` : ""}
              <a href="${esc(movie.movieUrl)}" target="_blank" rel="noopener">open ↗</a></div>
            <table class="sw-table"><thead><tr><th>#</th><th>Time</th><th>Performers</th><th></th></tr></thead><tbody>${d18Rows}</tbody></table>
          </div>` : `<div class="sw-muted">${movieErr ? esc(movieErr) : "This group has no Data18 or AEBN movie URL."}</div>`}

        ${allDone ? `<div class="swp-success sw-alldone">🎉 All ${vs.length} virtual scenes are complete. You're done with this group.</div>` : ""}

        ${!finished ? `
        <div class="sw-create">
          <div class="sw-sub">Scene ${n}${d18.length ? ` of ${d18.length}` : ""} starts at ${fmt(openStart)}</div>
          ${isLastByCount ? `
            <p class="swp-hint">This is the last scene: it runs from ${fmt(openStart)} to the end of the file (${fmt(fileDur)}).</p>
            <div class="sw-create-btns">
              <button class="swp-btn swp-btn-primary" id="sw-last" type="button">Create Scene ${n} (${fmt(openStart)} – end)</button>
            </div>` : `
            <p class="swp-hint">Scrub to where scene ${n} ends, then click <b>Mark end of scene ${n}</b>. That creates Scene ${n} and starts Scene ${n + 1} at that time.${cur18?.endSeconds != null && next18 ? ` ${est ? `${esc(lbl)}'s scene lengths put scene ${n}'s end at about ${fmt(cur18.endSeconds)} and scene ${n + 1}'s start at about ${fmt(next18.startSeconds)}; check them against the video.` : `${esc(lbl)} says scene ${n} ends at ${fmt(cur18.endSeconds)} and scene ${n + 1} starts at ${fmt(next18.startSeconds)}.`}` : ""}</p>
            <p class="swp-hint">Player: <b id="sw-now">${fmt(playerTime())}</b></p>
            <div class="sw-create-btns">
              ${jumpTo != null ? `<button class="swp-btn swp-btn-secondary" id="sw-jump" type="button">Jump to scene ${n + 1}'s ${est ? "estimated " : ""}start (${tilde}${fmt(jumpTo)})</button>` : ""}
              <button class="swp-btn swp-btn-primary" id="sw-mark" type="button">Mark end of scene ${n}</button>
              <button class="swp-btn swp-btn-secondary" id="sw-last" type="button" title="Scene ${n} runs to the end of the file">🏁 Scene ${n} is the last scene</button>
            </div>`}
        </div>` : ""}

        <div class="sw-sub">Virtual scenes · ${done} of ${vs.length} complete
          ${vs.length || marks.length ? `<button class="swp-btn swp-btn-secondary swp-btn-xs" id="sw-undo" type="button" title="Removes the newest virtual scene and the mark after it">Undo last</button>` : ""}</div>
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
    document.getElementById("sw-jump")?.addEventListener("click", () => seek(jumpTo));
    document.getElementById("sw-mark")?.addEventListener("click", () => markEnd(original, group, vs, marks, openStart));
    document.getElementById("sw-last")?.addEventListener("click", () => createLast(original, group, vs, marks, openStart));
    document.getElementById("sw-undo")?.addEventListener("click", () => undoLast(original, vs, marks, group));
    h.content().querySelectorAll(".sw-vs-seek").forEach(b => b.onclick = () => seek(+b.dataset.t));
    h.content().querySelectorAll(".sw-vs-go").forEach(b => b.onclick = () => processVirtual(b.dataset.id));
    h.content().querySelectorAll(".sw-vs-cover").forEach(b => b.onclick = async () => {
      try { await setCoverFromFrame(b.dataset.id); h.setStatus("Cover set from the player."); setTimeout(() => h.setStatus(""), 1500); }
      catch (e) { h.setError(e.message); }
    });
  }

  // ── Set up movie: find the movie, create its group, scene at index 99 ──────
  // Search, scrape and create run in Python (moviesetup.py, ported from the
  // user's data18_batch_import.py). Nothing is created until you confirm.

  // Same cleanup as the script: drop [tags]/(tags), dots/underscores, quality
  // tokens; then "Vol. 5" / "v5" / "Part 5" / trailing " 5" -> "#5".
  function movieTitleFromFile(name) {
    let t = String(name || "").replace(/\.[^.]+$/, "");
    t = t.replace(/[\[\(][^\[\]\(\)]*[\]\)]/g, " ").replace(/[._]/g, " ");
    t = t.replace(/\b(?:2160p|1080p|720p|480p|4k|x264|x265|h264|h265|hevc|xvid|aac|web[- ]?dl|webrip|bluray|brrip|dvdrip|hdtv)\b/gi, " ");
    t = t.replace(/\s+/g, " ").trim();
    t = t.replace(/\b[Vv](?:ol(?:ume)?)?\.?\s*(\d+)\b/g, "#$1").replace(/\b[Pp](?:ar)?t\.?\s*(\d+)\b/g, "#$1");
    return t.replace(/([^#])(\s)(\d+)$/, "$1$2#$3").trim();
  }

  const pct = x => `${Math.round((x || 0) * 100)}%`;
  const yearOf = d => (d || "").slice(0, 4);

  async function renderMovieSetup(sceneId, opts = {}) {
    const h = H();
    markTab("start");
    h.setError(""); h.setStatus(""); h.steps(null); h.setFooter(null);
    let scene;
    try { scene = await loadScene(sceneId); } catch (e) { h.setError(e.message); return; }
    const f = scene.files?.[0];
    let group = null;
    if (opts.groupId) {
      try { group = await loadGroupForCompare(opts.groupId); } catch (e) { h.setError(e.message); return; }
      scene.rescrapeGroup = group;
    }
    const q = opts.query ?? (group ? group.name : movieTitleFromFile(f?.basename));
    h.content().innerHTML = `
      <div class="sw-movie">
        <div class="sw-h">🎞 ${group ? `Re-scrape “${esc(group.name)}”` : "Set up movie"}</div>
        <p class="swp-hint">${group ? `Pick the Data18 or AEBN match; the next step compares it with the group as it is now.` : `File: <b>${esc(f?.basename || "")}</b>`}</p>
        <label class="sw-field">Search Data18 and AEBN for
          <div class="sw-rename-row"><input class="sw-input" id="sw-mv-q" value="${esc(q)}" />
          <button class="swp-btn swp-btn-primary swp-btn-xs" id="sw-mv-search" type="button">Search</button></div></label>
        <label class="sw-field">…or paste a Data18 or AEBN movie address
          <div class="sw-rename-row"><input class="sw-input" id="sw-mv-url" placeholder="https://www.data18.com/movies/… or https://straight.aebn.com/straight/movies/…" value="${esc(opts.url || "")}" />
          <button class="swp-btn swp-btn-secondary swp-btn-xs" id="sw-mv-go" type="button">Use this</button></div></label>
        <div id="sw-mv-list"></div>
        <div id="sw-mv-results"></div>
        <p><button class="swp-btn swp-btn-secondary swp-btn-xs" id="sw-mv-back" type="button">‹ Back to Start</button></p>
      </div>`;
    const go = (args) => movieSearch(scene, args);
    document.getElementById("sw-mv-search").onclick = () => go({ query: document.getElementById("sw-mv-q").value });
    document.getElementById("sw-mv-q").onkeydown = e => { if (e.key === "Enter") go({ query: e.target.value }); };
    document.getElementById("sw-mv-go").onclick = () => go({ url: document.getElementById("sw-mv-url").value.trim() });
    document.getElementById("sw-mv-back").onclick = () => renderStart(sceneId);
    if (opts.auto !== false) go(opts.url ? { url: opts.url } : { query: q });
  }

  async function movieSearch(scene, args) {
    const h = H(); const box = document.getElementById("sw-mv-list");
    h.setError(""); h.setStatus(args.url ? "Reading the movie page…" : "Searching…");
    box.innerHTML = ""; document.getElementById("sw-mv-results").innerHTML = ""; h.setFooter(null);
    let r;
    try { r = await runTask("Movie Search", { query: args.query || "", url: args.url || "" }); }
    catch (e) { h.setStatus(""); h.setError(e.message); return; }
    h.setStatus("");
    const th = r.threshold ?? 0.75;
    const dupes = (scene.rescrapeGroup ? [] : (r.duplicates || [])).map(g => `
      <div class="sw-mv-dupe">
        <span>Existing group <a href="/groups/${g.id}" target="_blank" rel="noopener">${esc(g.name)} ↗</a>${g.date ? ` (${esc(yearOf(g.date))})` : ""} · ${g.why === "same URL" ? "same URL" : pct(g.score)}</span>
        <button class="swp-btn swp-btn-primary swp-btn-xs sw-mv-attach" data-id="${g.id}" data-name="${esc(g.name)}" type="button">Add this scene to it</button>
      </div>`).join("");
    const cands = (r.candidates || []).map((c, i) => `
      <div class="sw-mv-cand ${c.score >= th ? "sw-mv-good" : ""}" data-i="${i}" role="button" tabindex="0">
        ${c.thumb ? `<button type="button" class="sw-mv-thumb" data-src="${esc(c.thumb)}" title="Show the cover"><img src="${esc(c.thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer" /></button>` : `<span class="sw-mv-noimg"></span>`}
        <span class="sw-mv-title"><b>${esc(c.title)}</b><br><span class="sw-muted">${movieSourceLabel(c.source)} · match ${pct(c.score)}${c.also ? ` · also on ${movieSourceLabel(c.also.source)} (both URLs are saved)` : ""}</span>
          ${c.url ? ` <a href="${esc(c.url)}" target="_blank" rel="noopener">open ↗</a>` : ""}</span>
      </div>`).join("");
    const best = r.candidates?.[0];
    box.innerHTML = `
      ${(r.notes || []).map(n => `<p class="sw-muted">${esc(n)}</p>`).join("")}
      ${dupes ? `<div class="sw-sub">Already in your Stash</div>${dupes}` : ""}
      <div class="sw-sub">Matches <span class="sw-muted">· click one to see it below${best && best.score >= th ? "" : `; none scores ${pct(th)}, check carefully`}</span></div>
      ${cands || `<p class="sw-muted">Nothing found for “${esc(r.query)}”. Edit the title and search again, or paste a Data18 or AEBN address.</p>`}`;
    const pick = i => {
      box.querySelectorAll(".sw-mv-cand").forEach(el => el.classList.toggle("sw-mv-sel", +el.dataset.i === i));
      moviePreview(scene, r.candidates[i]);
    };
    box.querySelectorAll(".sw-mv-thumb").forEach(b => b.onclick = async e => {
      e.stopPropagation();
      const c = r.candidates[+b.closest(".sw-mv-cand").dataset.i];
      const big = c.movie?.front_cover_url || setupCache.get(c.url)?.front_cover_url;
      const view = showCover(big || b.dataset.src);
      if (big || !c.url) return;
      try {   // search gives a small thumbnail; the movie page has the full cover
        const m = await runTask("Movie Scrape", { url: c.url });
        setupCache.set(c.url, m);
        if (m.front_cover_url && view.isConnected) view.querySelector("img").src = m.front_cover_url;
      } catch (_) { /* keep the thumbnail */ }
    });
    box.querySelectorAll(".sw-mv-cand").forEach(el => {
      el.onclick = e => { if (!e.target.closest("a, .sw-mv-thumb")) pick(+el.dataset.i); };
      el.onkeydown = e => { if (e.key === "Enter") pick(+el.dataset.i); };
    });
    box.querySelectorAll(".sw-mv-attach").forEach(b => b.onclick = () => movieAttach(scene, b.dataset.id, b.dataset.name));
    // The best match (or a pasted URL) is shown straight away.
    if (best && (args.url || best.score >= th)) pick(0);
  }

  async function moviePreview(scene, cand) {
    if (scene.rescrapeGroup) return movieCompare(scene, cand);
    const h = H(); const box = document.getElementById("sw-mv-results");
    h.setError(""); h.setStatus("Reading the movie page…"); h.setFooter(null);
    box.innerHTML = `<p class="swp-hint">Reading “${esc(cand.title)}”…</p>`;
    const cacheKey = cand.url + (cand.also ? `|${cand.also.url}` : "");
    let m = !cand.movie && setupCache.get(cacheKey);
    try { m = m || await runTask("Movie Scrape", cand.movie ? { url: cand.url || "", movie: cand.movie } : { url: cand.url, ...(cand.also ? { also: cand.also } : {}) }); }
    catch (e) { h.setStatus(""); h.setError(e.message); return; }
    if (!cand.movie && cand.url) setupCache.set(cacheKey, m);
    h.setStatus("");
    const ms = await moveSettings();
    const f = scene.files?.[0];
    const sceneTitle = cleanMovieName(f?.basename || "").replace(/\.[^.]+$/, "");
    const folderFor = (title, year) => `${ms.movies}/${stripName(title)}${year ? ` (${year})` : ""}`;
    const dupeUrl = (m.duplicates || []).find(g => g.why === "same URL");
    box.innerHTML = `
      <div class="sw-sub">Selected: ${esc(cand.title)}</div>
      <div class="sw-mv-preview">
        ${m.front_cover_url ? `<img class="sw-mv-cover" src="${esc(m.front_cover_url)}" alt="" title="Show the cover" referrerpolicy="no-referrer" />` : ""}
        <div class="sw-mv-facts">
          <label class="sw-field">Group name <input class="sw-input" id="sw-mv-name" value="${esc(m.title || "")}" /></label>
          <div><b>Date:</b> ${esc(m.date || "—")} · <b>Length:</b> ${m.duration_seconds ? fmt(m.duration_seconds) : "—"}</div>
          <div><b>Studio:</b> ${esc(m.studio_name || "—")} ${m.studio_name ? (m.studio ? `<span class="sw-ok">✓ in your Stash</span>` : `<span class="sw-todo">not in your Stash; left empty</span>`) : ""}</div>
          <div><b>Source:</b> ${(m.urls || [m.url]).map(u => `<a href="${esc(u || "")}" target="_blank" rel="noopener">${movieSourceLabel(siteOfUrl(u)?.id || m.source)} ↗</a>`).join(" + ")} · back cover ${m.back_cover_url ? "✓" : "—"}</div>
          ${(m.notes || []).map(n => `<div class="sw-muted">${esc(n)}</div>`).join("")}
          ${m.synopsis ? `<p class="sw-mv-syn">${esc(m.synopsis)}</p>` : ""}
        </div>
      </div>
      <div class="sw-sub">This scene</div>
      <label class="sw-field">Scene title <input class="sw-input" id="sw-mv-stitle" value="${esc(sceneTitle)}" /></label>
      <p class="sw-muted">Goes in the group at scene index 99, with the movie's date, description, URL${m.studio ? " and studio" : ""}.</p>
      <div class="sw-sub">Folder</div>
      ${yearOf(m.date) ? "" : `<label class="sw-field">No year on this movie. Year for the folder <input class="sw-input" id="sw-mv-year" inputmode="numeric" maxlength="4" placeholder="e.g. 2026" /></label>`}
      <p>When you complete the scene, the file is moved to <b id="sw-mv-folder"></b> (created then).</p>
      ${dupeUrl ? `<p class="swp-error-inline">A group with this URL already exists: <a href="/groups/${dupeUrl.id}" target="_blank" rel="noopener">${esc(dupeUrl.name)}</a>. Use “Add this scene to it” instead.</p>` : ""}`;
    box.querySelector(".sw-mv-cover")?.addEventListener("click", () => showCover(m.front_cover_url));
    const nameEl = document.getElementById("sw-mv-name"), yearEl = document.getElementById("sw-mv-year");
    const folder = () => folderFor(nameEl.value.trim(), yearOf(m.date) || (yearEl?.value || "").trim());
    const upd = () => { document.getElementById("sw-mv-folder").textContent = folder(); };
    nameEl.oninput = upd; if (yearEl) yearEl.oninput = upd; upd();
    h.setFooter(dupeUrl ? `<button id="sw-mv-attach-dup" class="swp-btn swp-btn-primary">Add this scene to “${esc(dupeUrl.name)}”</button>`
      : `<button id="sw-mv-create" class="swp-btn swp-btn-primary">Create group and set up scene</button>`);
    document.getElementById("sw-mv-attach-dup")?.addEventListener("click", () => movieAttach(scene, dupeUrl.id, dupeUrl.name));
    document.getElementById("sw-mv-create")?.addEventListener("click", async () => {
      const name = nameEl.value.trim();
      const year = (yearEl?.value || "").trim();
      if (!name) return h.setError("The group needs a name.");
      if (yearEl && year && !/^(19|20)\d\d$/.test(year)) return h.setError("The year should look like 2026.");
      h.setError(""); h.setStatus("Creating the group…"); h.setFooter(null);
      try {
        const out = await runTask("Movie Create", { scene_id: scene.id, movie: { ...m, title: name },
          scene_title: document.getElementById("sw-mv-stitle").value.trim() });
        if (yearEl) {   // no year on the group: remember the folder on the scene for the move
          await gql(`mutation($i: SceneUpdateInput!) { sceneUpdate(input: $i) { id } }`,
            { i: { id: scene.id, custom_fields: { partial: { [FOLDER_FIELD]: folder() } } } });
        }
        h.setStatus(`Created “${out.group.name}”.`); setTimeout(() => h.setStatus(""), 2000);
        refreshStashPage();
        startFromScene(scene.id);   // rename if needed (Start), else Virtual Scenes
      } catch (e) { h.setStatus(""); h.setError(e.message); moviePreview(scene, cand); }
    });
  }

  async function loadGroupForCompare(id) {
    const g = (await gql(`query($id: ID!) { findGroup(id: $id) { id name date duration director synopsis urls
      studio { id name } front_image_path back_image_path } }`, { id })).findGroup;
    if (!g) throw new Error(`Group ${id} not found.`);
    return g;
  }

  // Re-scrape: the group (and the movie scene) as they are now next to the
  // picked Data18/AEBN record. A row is ticked when the current value is
  // empty and the new one isn't; tick anything else you want replaced.
  async function movieCompare(scene, cand) {
    const h = H(); const box = document.getElementById("sw-mv-results");
    h.setError(""); h.setStatus("Reading the movie page…"); h.setFooter(null);
    box.innerHTML = `<p class="swp-hint">Reading “${esc(cand.title)}”…</p>`;
    const cacheKey = cand.url + (cand.also ? `|${cand.also.url}` : "");
    let m = !cand.movie && setupCache.get(cacheKey);
    let g;
    try {
      m = m || await runTask("Movie Scrape", cand.movie ? { url: cand.url || "", movie: cand.movie } : { url: cand.url, ...(cand.also ? { also: cand.also } : {}) });
      if (!cand.movie && cand.url) setupCache.set(cacheKey, m);
      g = await loadGroupForCompare(scene.rescrapeGroup.id);   // fresh, in case it changed
    } catch (e) { h.setStatus(""); h.setError(e.message); return; }
    h.setStatus("");
    const sc = scene;   // loaded with SCENE_FIELDS (date, details, studio, urls)
    const newUrls = (m.urls || [m.url]).filter(Boolean);
    // New links first (the workspace reads the first Data18/AEBN URL), old ones kept below.
    const mergedGroupUrls = [...new Set([...newUrls, ...(g.urls || [])])];
    const sceneUrls = [...new Set([...(sc.urls || []), ...newUrls])];
    const img = u => u ? `<img class="sw-cmp-img" src="${esc(u)}" alt="" referrerpolicy="no-referrer" />` : `<span class="sw-muted">none</span>`;
    const txt = v => v ? esc(String(v)) : `<span class="sw-muted">empty</span>`;
    const long = v => v ? `<div class="sw-cmp-long">${esc(v)}</div>` : `<span class="sw-muted">empty</span>`;
    const urlList = l => l.length ? l.map(u => `<div class="sw-cmp-url">${esc(u)}</div>`).join("") : `<span class="sw-muted">none</span>`;
    const same = (a, b) => String(a ?? "").trim() === String(b ?? "").trim();
    const hasImg = p => p && !/default=true/.test(p);
    const newStudio = m.studio ? m.studio.name : (m.studio_name ? `${m.studio_name} (not in your Stash)` : "");
    const rows = [
      { sect: "Group", key: "name", label: "Name", cur: txt(g.name), nw: txt(m.title), can: !!m.title && !same(g.name, m.title), def: !g.name },
      { sect: "Group", key: "date", label: "Date", cur: txt(g.date), nw: txt(m.date), can: !!m.date && !same(g.date, m.date), def: !g.date },
      { sect: "Group", key: "duration", label: "Length", cur: txt(g.duration ? fmt(g.duration) : ""), nw: txt(m.duration_seconds ? fmt(m.duration_seconds) : ""),
        can: m.duration_seconds != null && +g.duration !== +m.duration_seconds, def: !g.duration },
      { sect: "Group", key: "director", label: "Director", cur: txt(g.director), nw: txt(m.director), can: !!m.director && !same(g.director, m.director), def: !g.director },
      { sect: "Group", key: "studio", label: "Studio", cur: txt(g.studio?.name), nw: txt(newStudio), can: !!m.studio && g.studio?.id !== m.studio.id, def: !g.studio },
      { sect: "Group", key: "synopsis", label: "Synopsis", cur: long(g.synopsis), nw: long(m.synopsis), can: !!m.synopsis && !same(g.synopsis, m.synopsis), def: !g.synopsis },
      { sect: "Group", key: "front", label: "Front cover", cur: img(hasImg(g.front_image_path) ? g.front_image_path : ""), nw: img(m.front_cover_url), can: !!m.front_cover_url, def: !hasImg(g.front_image_path) },
      { sect: "Group", key: "back", label: "Back cover", cur: img(hasImg(g.back_image_path) ? g.back_image_path : ""), nw: img(m.back_cover_url), can: !!m.back_cover_url, def: !hasImg(g.back_image_path) },
      { sect: "Group", key: "urls", label: "URLs", cur: urlList(g.urls || []), nw: urlList(mergedGroupUrls),
        can: newUrls.length && JSON.stringify(mergedGroupUrls) !== JSON.stringify(g.urls || []), def: true,
        note: "New links first (the workspace reads the first one); existing links kept below." },
      { sect: "Movie scene", key: "s_date", label: "Date", cur: txt(sc.date), nw: txt(m.date), can: !!m.date && !same(sc.date, m.date), def: !sc.date },
      { sect: "Movie scene", key: "s_details", label: "Details", cur: long(sc.details), nw: long(m.synopsis), can: !!m.synopsis && !same(sc.details, m.synopsis), def: !sc.details },
      { sect: "Movie scene", key: "s_studio", label: "Studio", cur: txt(sc.studio?.name), nw: txt(newStudio), can: !!m.studio && sc.studio?.id !== m.studio.id, def: !sc.studio },
      { sect: "Movie scene", key: "s_urls", label: "URLs", cur: urlList(sc.urls || []), nw: urlList(sceneUrls), can: JSON.stringify(sceneUrls) !== JSON.stringify(sc.urls || []), def: !(sc.urls || []).length },
    ];
    let sect = "";
    box.innerHTML = `
      <div class="sw-sub">Compare with: ${esc(cand.title)} ${(m.urls || [m.url]).filter(Boolean).map(u => `<a href="${esc(u)}" target="_blank" rel="noopener">${movieSourceLabel(siteOfUrl(u)?.id || m.source)} ↗</a>`).join(" + ")}</div>
      ${(m.notes || []).map(n => `<p class="sw-muted">${esc(n)}</p>`).join("")}
      <table class="sw-table sw-cmp">
        <tr><th></th><th>Now</th><th>From ${esc(movieSourceLabel(m.source))}</th><th>Use</th></tr>
        ${rows.map(r => `${r.sect !== sect ? `<tr class="sw-cmp-sect"><td colspan="4">${esc(sect = r.sect)}</td></tr>` : ""}
          <tr class="${r.can ? "" : "sw-cmp-same"}"><th>${esc(r.label)}${r.note ? `<div class="sw-muted">${esc(r.note)}</div>` : ""}</th>
            <td>${r.cur}</td><td>${r.nw}</td>
            <td>${r.can ? `<input type="checkbox" class="sw-cmp-use" data-k="${r.key}" ${r.def ? "checked" : ""} />` : `<span class="sw-muted">same</span>`}</td></tr>`).join("")}
      </table>
      <p class="sw-muted">Rows are ticked where the group or scene has nothing yet. Tick any other row to replace it. Studios are never created.</p>`;
    box.querySelectorAll(".sw-cmp-img").forEach(el => el.onclick = () => showCover(el.src));
    h.setFooter(`<button id="sw-cmp-back" class="swp-btn swp-btn-secondary">← Start</button>
      <button id="sw-cmp-apply" class="swp-btn swp-btn-primary">Update the ticked fields</button>`);
    document.getElementById("sw-cmp-back").onclick = () => renderStart(scene.id);
    document.getElementById("sw-cmp-apply").onclick = async () => {
      const use = new Set([...box.querySelectorAll(".sw-cmp-use:checked")].map(x => x.dataset.k));
      if (!use.size) return h.setError("Nothing is ticked.");
      const gi = { id: g.id }, si = { id: sc.id };
      if (use.has("name")) gi.name = m.title;
      if (use.has("date")) gi.date = m.date;
      if (use.has("duration")) gi.duration = Math.round(m.duration_seconds);
      if (use.has("director")) gi.director = m.director;
      if (use.has("studio")) gi.studio_id = m.studio.id;
      if (use.has("synopsis")) gi.synopsis = m.synopsis;
      if (use.has("front")) gi.front_image = m.front_cover_url;
      if (use.has("back")) gi.back_image = m.back_cover_url;
      if (use.has("urls")) gi.urls = mergedGroupUrls;
      if (use.has("s_date")) si.date = m.date;
      if (use.has("s_details")) si.details = m.synopsis;
      if (use.has("s_studio")) si.studio_id = m.studio.id;
      if (use.has("s_urls")) si.urls = sceneUrls;
      h.setError(""); h.setStatus("Updating…"); h.setFooter(null);
      try {
        if (Object.keys(gi).length > 1) await gql(`mutation($i: GroupUpdateInput!) { groupUpdate(input: $i) { id } }`, { i: gi });
        if (Object.keys(si).length > 1) await gql(`mutation($i: SceneUpdateInput!) { sceneUpdate(input: $i) { id } }`, { i: si });
        h.setStatus(`Updated ${use.size} field${use.size === 1 ? "" : "s"}.`); setTimeout(() => h.setStatus(""), 2500);
        refreshStashPage();
        startFromScene(scene.id);
      } catch (e) { h.setStatus(""); h.setError(e.message); movieCompare(scene, cand); }
    };
  }

  const setupCache = new Map();   // Data18 URL -> scraped record (this page visit)

  // A cover, whole, over the page; click anywhere (or Esc) to close.
  function showCover(src) {
    document.getElementById("sw-cover-view")?.remove();
    const d = document.createElement("div");
    d.id = "sw-cover-view";
    d.innerHTML = `<img src="${esc(src)}" alt="" referrerpolicy="no-referrer" />`;
    const close = () => { d.remove(); document.removeEventListener("keydown", esc_); };
    const esc_ = e => { if (e.key === "Escape") close(); };
    d.onclick = close; document.addEventListener("keydown", esc_);
    document.body.appendChild(d);
    return d;
  }

  async function movieAttach(scene, groupId, name) {
    const h = H();
    h.setError(""); h.setStatus(`Adding to “${name}”…`); h.setFooter(null);
    try {
      await runTask("Movie Attach", { scene_id: scene.id, group_id: groupId });
      h.setStatus(""); refreshStashPage(); startFromScene(scene.id);
    } catch (e) { h.setStatus(""); h.setError(e.message); }
  }

  // ── Movie file name: every movie file ends in "#<number>" ─────────────────
  // Same rule as the JDownloader mover: "Title 2" / "Title v2" → "Title #2";
  // a trailing year (1900–2099, no "v") is left alone.
  function cleanMovieName(name) {
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
    const m = /\s+(v\s*)?(\d+)$/i.exec(base);
    if (!m || (!m[1] && /^(19|20)\d\d$/.test(m[2]))) return name;
    return `${base.slice(0, m.index).trimEnd()} #${m[2]}${ext}`;
  }

  // Shown at the top of the Start page only when the movie file ends in a
  // number the rule would change ("Title 2", "Title v2"); un-numbered movies
  // are left alone. Pre-filled with the cleaned name, editable.
  // Only the full movie file (scene_index 99 in a group), not a single scene
  // that happens to be in a movie's group.
  function needsRename(scene) {
    const f = scene?.files?.[0];
    return !!f && (scene.groups || []).some(g => g.scene_index === 99) && cleanMovieName(f.basename) !== f.basename;
  }

  function renameBlock(scene) {
    if (!needsRename(scene)) return "";
    const f = scene.files[0];
    return `
        <div class="sw-rename">
          <div class="sw-sub">Rename the movie file</div>
          <p class="swp-hint">Movie files end in <b>#&lt;number&gt;</b>. This renames the file where it is (no copy) and keeps it on this scene.</p>
          <div class="sw-rename-row">
            <input type="text" id="sw-rename-name" class="text-input form-control" value="${esc(cleanMovieName(f.basename))}" />
            <button class="swp-btn swp-btn-primary swp-btn-xs" id="sw-rename" type="button">Rename</button>
          </div>
          <span class="sw-muted">Now: ${esc(f.basename)}</span>
          <button class="swp-btn swp-btn-secondary swp-btn-xs" id="sw-rename-skip" type="button">Keep this name, open the movie</button>
        </div>`;
  }

  // After the rename (or "keep this name"): on to the movie's virtual scenes.
  // The movie's file needs "#N": just the rename, then on to the movie.
  async function renderRename(sceneId) {
    const h = H();
    markTab("start");
    h.setError(""); h.setStatus(""); h.steps(null); h.setFooter(null);
    let scene;
    try { scene = await loadScene(sceneId); } catch (e) { h.setError(e.message); return; }
    if (!needsRename(scene)) return openMovie(scene);
    h.content().innerHTML = `<div class="sw-start">${renameBlock(scene)}</div>`;
    document.getElementById("sw-rename").onclick = () => renameMovieFile(scene);
    document.getElementById("sw-rename-skip").onclick = () => openMovie(scene);
  }

  // Have Stash's own page refetch, so the scene shows what we just saved.
  async function refreshStashPage() {
    try { await window.PluginApi?.utils?.StashService?.getClient?.()?.refetchQueries({ include: "active" }); } catch (_) {}
  }

  function openMovie(scene) {
    const group = groupOfOriginal(scene);
    if (group) startGroup(scene.id, group.id); else renderStart(scene.id);
  }

  async function renameMovieFile(original) {
    const h = H();
    const f = original.files?.[0];
    const name = (document.getElementById("sw-rename-name")?.value || "").trim();
    h.setError("");
    const ext = s => (s.match(/\.[^.]+$/) || [""])[0].toLowerCase();
    if (!f) return h.setError("This scene has no file.");
    if (!name || /[\\/:*?"<>|]/.test(name) || name === "." || name === "..") return h.setError('That name has characters a file name can\'t use (\\ / : * ? " < > |).');
    if (ext(name) !== ext(f.basename)) return h.setError(`Keep the extension ${ext(f.basename)}.`);
    if (name === f.basename) return h.setError("That's the current name.");
    await readMoves();
    if (activeMoves().some(j => j.fileId === String(f.id))) return h.setError("This file is being moved right now. Rename it after the move finishes.");
    const folder = f.path.slice(0, f.path.length - f.basename.length).replace(/[\\/]$/, "");
    h.setStatus("Renaming…");
    try {
      // Stash's own move: same folder, so a plain rename on disk. It refuses
      // if the name is taken, and updates the same file on the same scene.
      await gql(`mutation($i: MoveFilesInput!) { moveFiles(input: $i) }`,
        { i: { ids: [f.id], destination_folder: folder, destination_basename: name } });
      h.setStatus("Renamed."); setTimeout(() => h.setStatus(""), 1500);
      refreshStashPage();
      openMovie(original);
    } catch (e) { h.setStatus(""); h.setError(`Not renamed: ${e.message}`); }
  }

  // ── Covers: a frame from the player, and marker thumbnails ─────────────────

  function videoEl() { return document.querySelector("video.vjs-tech, video"); }

  function frameDataUrl() {
    const v = videoEl();
    if (!v || !v.videoWidth) throw new Error("Start the player first, so there is a frame to use.");
    const c = document.createElement("canvas");
    c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.9);
  }

  async function setCover(sceneId, dataUrl) {
    await gql(`mutation($i: SceneUpdateInput!) { sceneUpdate(input: $i) { id } }`, { i: { id: sceneId, cover_image: dataUrl } });
  }

  const setCoverFromFrame = async sceneId => setCover(sceneId, frameDataUrl());

  // The frame at `sec`, then back to where the player was.
  async function frameAt(sec) {
    const v = videoEl();
    if (!v || !v.videoWidth) return null;
    const back = v.currentTime, paused = v.paused;
    const seekTo = t => new Promise(res => {
      const on = () => { v.removeEventListener("seeked", on); res(); };
      v.addEventListener("seeked", on); v.currentTime = t; setTimeout(on, 4000);
    });
    try {
      v.pause();
      await seekTo(Math.max(0, sec));
      await new Promise(r => setTimeout(r, 150));
      return frameDataUrl();
    } catch (_) { return null; }
    finally { await seekTo(back); if (!paused) v.play().catch(() => {}); }
  }

  // Stash's own marker thumbnails: its Generate task for the original's
  // markers (by scene; generating by marker id alone does nothing). Missing
  // thumbnails are made, existing ones kept. Resolves when the job is done.
  async function generateMarkerThumbs(originalId) {
    try {
      const r = await gql(`mutation($i: GenerateMetadataInput!) { metadataGenerate(input: $i) }`,
        { i: { markers: true, markerScreenshots: true, markerImagePreviews: false, sceneIDs: [originalId] } });
      for (let i = 0; i < 90; i++) {
        await new Promise(res => setTimeout(res, 1000));
        const j = (await gql(`query($i: FindJobInput!) { findJob(input: $i) { status } }`, { i: { id: r.metadataGenerate } })).findJob;
        if (!j || j.status === "FINISHED" || j.status === "FAILED" || j.status === "CANCELLED") return;
      }
    } catch (_) { /* thumbnails are a nicety */ }
  }

  // A virtual scene's cover from its marker's thumbnail (used when the
  // player has no frame to give, e.g. the video isn't loaded).
  async function coverFromMarker(originalId, sceneId, start) {
    await generateMarkerThumbs(originalId);
    const d = await gql(`query($id: ID!) { findScene(id: $id) { scene_markers { seconds screenshot } } }`, { id: originalId });
    const m = d.findScene.scene_markers.find(x => Math.floor(x.seconds) === start);
    if (!m?.screenshot) return;
    const resp = await fetch(`${m.screenshot}${m.screenshot.includes("?") ? "&" : "?"}t=${Date.now()}`);
    if (!resp.ok || !(resp.headers.get("content-type") || "").includes("jpeg")) return; // still the placeholder
    const blob = await resp.blob();
    const dataUrl = await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
    await setCover(sceneId, dataUrl);
  }

  async function virtualTagId() {
    const d = await gql(`query($n: String!) { findTags(tag_filter: { name: { value: $n, modifier: EQUALS } }, filter: { per_page: 1 }) { tags { id } } }`, { n: "zzz-virtual" });
    if (d.findTags.tags[0]) return d.findTags.tags[0].id;
    return (await gql(`mutation { tagCreate(input: { name: "zzz-virtual" }) { id } }`)).tagCreate.id;
  }

  async function createMarker(original, index, seconds, tagId) {
    const r = await gql(`mutation($i: SceneMarkerCreateInput!) { sceneMarkerCreate(input: $i) { id } }`,
      { i: { scene_id: original.id, title: `Scene ${index}`, seconds, primary_tag_id: tagId } });
    return r.sceneMarkerCreate.id;
  }

  // A virtual scene starting at `start` (Marker Scenes' format), with its
  // start marker (reused if already marked) and a cover from that frame.
  async function createVirtual(original, group, index, start, tagId, tpl, marks) {
    let markerId = marks.find(m => m.seconds === start)?.id;
    if (!markerId) markerId = await createMarker(original, index, start, tagId);
    const input = {
      title: virtualTitle(tpl, group.name, index),
      urls: [`${location.origin}/scenes/${original.id}?t=${start}`],
      organized: false,
      groups: [{ group_id: group.id, scene_index: index }],
    };
    if (original.studio) input.studio_id = original.studio.id;
    const cover = await frameAt(start);
    if (cover) input.cover_image = cover;
    const created = (await gql(`mutation($i: SceneCreateInput!) { sceneCreate(input: $i) { id } }`, { i: input })).sceneCreate;
    if (!cover) coverFromMarker(original.id, created.id, start).catch(() => {});
    if (index === 1) {
      const others = (original.groups || []).filter(g => g.group.id !== group.id)
        .map(g => ({ group_id: g.group.id, scene_index: g.scene_index }));
      await gql(`mutation($i: SceneUpdateInput!) { sceneUpdate(input: $i) { id } }`,
        { i: { id: original.id, groups: [...others, { group_id: group.id, scene_index: 99 }] } });
    }
    return { sceneId: created.id, markerId };
  }

  // "Mark end of scene N" at the player's time t: creates Scene N (from where
  // it starts to t) and marks t as where Scene N+1 starts.
  async function markEnd(original, group, vs, marks, openStart) {
    const h = H();
    const t = Math.floor(playerTime());
    const n = vs.length + 1;
    if (t <= openStart) { h.setError(`Move the player past ${fmt(openStart)}, where scene ${n} starts.`); return; }
    h.setError(""); setBusy(true); h.setStatus(`Creating Scene ${n}…`);
    try {
      const tagId = await virtualTagId();
      const tpl = (await readSettings()).virtualTitleTemplate;
      await createVirtual(original, group, n, openStart, tagId, tpl, marks);
      await createMarker(original, n + 1, t, tagId);
      generateMarkerThumbs(original.id);
      setClosed(group.id, false);
    } catch (e) { h.setError(e.message); }
    finally { setBusy(false); h.setStatus(""); renderOverview(); }
  }

  // The last scene: from where it starts to the end of the file.
  async function createLast(original, group, vs, marks, openStart) {
    const h = H();
    const n = vs.length + 1;
    h.setError(""); setBusy(true); h.setStatus(`Creating Scene ${n}…`);
    try {
      const tagId = await virtualTagId();
      const tpl = (await readSettings()).virtualTitleTemplate;
      await createVirtual(original, group, n, openStart, tagId, tpl, marks);
      setClosed(group.id, true);
    } catch (e) { h.setError(e.message); }
    finally { setBusy(false); h.setStatus(""); renderOverview(); }
  }

  const closedKey = gid => `stashworkspace.closed.${gid}`;
  const isClosed = gid => { try { return localStorage.getItem(closedKey(gid)) === "1"; } catch (_) { return false; } };
  const setClosed = (gid, on) => { try { on ? localStorage.setItem(closedKey(gid), "1") : localStorage.removeItem(closedKey(gid)); } catch (_) {} };

  // Undo the newest step: the mark after the last scene (if any) and that
  // scene. The scene's own start mark stays, so marking resumes from it.
  async function undoLast(original, vs, marks, group) {
    const h = H();
    const v = vs[vs.length - 1];
    const after = marks.filter(m => m.seconds > (v ? v.start : -1));
    setBusy(true); h.setStatus("Undoing…");
    try {
      for (const m of after) await gql(`mutation($id: ID!) { sceneMarkerDestroy(id: $id) }`, { id: m.id });
      if (v?.substitute) await leaveGroup(v.id, group.id);   // a real scene: never deleted here
      else if (v) await gql(`mutation($id: ID!) { sceneDestroy(input: { id: $id }) }`, { id: v.id });
      setClosed(group.id, false);
    } catch (e) { h.setError(e.message); }
    finally { setBusy(false); h.setStatus(""); renderOverview(); }
  }

  // ── Processing one scene: gather sources, then apply ───────────────────────

  function processVirtual(id) {
    const s = readSession();
    writeSession({ ...s, targetId: id });
    openPanel(id, () => renderSources(id));
    // Put the player at this scene's start, so it's ready while you pick
    // sources and tag (the source scene itself starts at 0).
    if (s?.mode === "group") {
      if (id === s.originalId) seek(0);
      else loadScene(id).then(v => {
        const m = (v?.urls || []).find(u => VIRTUAL_URL.test(u))?.match(VIRTUAL_URL);
        const slot = (v?.custom_fields || {}).workspace_slot_start; // a substituted real scene
        if (m) seek(+m[2]); else if (slot != null) seek(+slot);
      }).catch(() => {});
    }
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
      // Group sources first (Data18 / AEBN know the performers), then stores (known
      // stores only; their Search button also checks the store directories),
      // then stash-boxes with what those found.
      const auto = work.srcs.filter(x => x.available && x.auto !== false);
      for (const x of auto.filter(x => x.role === "group")) {
        // A movie source is searched when the scene has its scene URL, or sits in a group with that source's movie URL.
        const known = siteById(x.id);
        const inGroup = !known || movieUrlFor({ urls: work.query.group_urls }, x.id);
        if ((work.query.scene_index && inGroup) || sceneUrlFor(work.query.urls, x.id)) await searchSource(x.id);
      }
      for (const x of auto.filter(x => x.role === "store")) {
        if (work.query.filename || work.query.performers.length) await searchSource(x.id, { auto: true });
      }
      for (const x of auto.filter(x => x.role === "box")) await searchSource(x.id, { auto: true });
    } catch (e) { h.setStatus(""); h.setError(e.message); }
  }

  const autoBoxes = () => work.srcs.filter(x => x.available && x.auto !== false && x.role === "box");

  // The pick the other sources should search with (and autoPick compares
  // against): a movie source's, Data18 before AEBN, else a store clip.
  const reference = () => {
    const picks = Object.entries(work.picked).filter(([, r]) => r);
    const groups = picks.filter(([id]) => roleOf(id) === "group").sort(([a], [b]) => siteRank(a) - siteRank(b));
    return (groups[0] || picks.find(([id]) => roleOf(id) === "store") || [])[1] || null;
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
      // A movie's scene order on Data18 / AEBN doesn't always match the file, so
      // list every scene of the movie; the one at this scene's number stays
      // picked, any other loads when clicked.
      if (roleOf(sourceId) === "group") await addMovieScenes(mine, sourceId);
    } catch (e) {
      if (work !== mine) return;
      mine.results[sourceId] = [];
      mine.errors[sourceId] = e.message;
    }
    drawSources();
  }

  async function addMovieScenes(mine, sourceId) {
    const q = mine.query;
    const group = { id: q.group_id, urls: q.group_urls || [] };
    if (!q.group_id || !movieUrlFor(group, sourceId)) return;   // this source has no URL on the group
    let movie;
    try { movie = await groupMovie(group, false, sourceId); } catch (_) { return; }
    if (!movie?.scenes?.length || work !== mine) return;
    const have = mine.results[sourceId] || [];
    const src = srcInfo(sourceId);
    const list = movie.scenes.map(x => {
      const full = have.find(r => r.contentUrl === x.sceneUrl);
      const rec = full || {
        source: sourceId, sourceLabel: src?.label || sourceId, contentUrl: x.sceneUrl, thumbnail: x.image,
        studioName: "", needsScrape: true,
        scraped: { title: x.title, date: null, description: "", performers: x.performers || [], keywords: [], urls: [] },
      };
      rec.movieIndex = x.sceneIndex;
      rec.movieTime = x.startSeconds != null ? `${movie.estimated ? "≈" : ""}${fmt(x.startSeconds)}–${fmt(x.endSeconds)}` : x.lengthText;
      return rec;
    });
    // Anything the search found that isn't in the movie list (a pasted URL) stays on top.
    mine.results[sourceId] = [...have.filter(r => !list.includes(r)), ...list];
  }

  // A movie scene that's only listed: read its page on that site, pick it, and
  // search the stash-boxes again with it.
  async function loadMovieScene(sourceId, r) {
    const mine = work;
    const h = H();
    h.setStatus(`Reading ${r.sourceLabel || "the"} scene ${r.movieIndex}…`);
    try {
      const out = await runTask("Workspace Search", { source: sourceId, query: { ...mine.query, scene_url: r.contentUrl } }, srcInfo(sourceId).plugin);
      const full = out.records[0];
      if (!full || work !== mine) return;
      Object.assign(r, full, { needsScrape: false });
      mine.picked[sourceId] = r;
      h.setStatus("");
      drawSources();
      autoBoxes().forEach(b => { mine.picked[b.id] = null; searchSource(b.id, { auto: true }); });
    } catch (e) { h.setStatus(""); h.setError(e.message); }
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

  // A scene with a file in a group that isn't set up as a movie yet (no
  // Data18 movie URL, not at index 99): offer to make it the group's full
  // movie and create virtual scenes from it.
  function movieOffer(scene) {
    if (readSession()?.mode === "group" || !(scene.files || []).length || isVirtual(scene)) return "";
    const groups = (scene.groups || []).filter(g => g.scene_index !== 99 && !movieUrlOf(g.group));
    if (!groups.length) return "";
    return `<div class="sw-movie-offer">
      <span>Is this a full movie?</span>
      ${groups.map(g => `<button type="button" class="swp-btn swp-btn-secondary swp-btn-xs sw-make-movie" data-group="${g.group.id}">Create virtual scenes in “${esc(g.group.name)}”</button>`).join("")}
      <span class="sw-muted">Add the group's Data18 or AEBN movie URL to get its scene list and times; without it you mark the scenes by hand.</span>
    </div>`;
  }

  // Search words to click into a query: studio, each performer and the title,
  // from the reference pick (Data18 / store clip) and from the scene itself.
  function searchPills() {
    const ref = reference();
    const out = [], seen = new Set();
    // kind: studio | title | female | male | performer (gender unknown) | filename
    const add = (kind, k, v) => { v = String(v || "").replace(/\.{3}$|…$/, "").trim(); const key = v.toLowerCase(); if (v && !seen.has(key)) { seen.add(key); out.push({ kind, k, v }); } };
    const perf = name => {
      const g = (work.genders || {})[name.toLowerCase()];
      const kind = g === "FEMALE" ? "female" : g === "MALE" ? "male" : "performer";
      add(kind, kind === "female" ? "Performer (female)" : kind === "male" ? "Performer (male)" : "Performer", name);
    };
    if (ref) { add("studio", "Studio", ref.studioName); (ref.scraped.performers || []).forEach(perf); add("title", "Title", ref.scraped.title); }
    const q = work.query;
    add("studio", "Studio", q.studio); (q.performers || []).forEach(perf);
    const stem = (q.filename || "").replace(/\.[^.]+$/, "");
    stem.split(" - ").forEach((part, i) => add(i ? "title" : "filename", i ? "Title (filename)" : "Filename", part));
    if (!isVirtual(work.scene)) add("title", "Title", q.title);
    return out;
  }

  // Performer genders for the pill colours: from any stash-box result, then
  // your Stash (name or alias). Redraws once when something new is learned.
  async function learnGenders() {
    if (!work) return;
    const mine = work;
    mine.genders = mine.genders || {};
    let changed = false;
    for (const list of Object.values(mine.results)) {
      if (!Array.isArray(list)) continue;
      for (const r of list) for (const [n, g] of Object.entries(r.scraped.performerGenders || {})) {
        if (g && !mine.genders[n.toLowerCase()]) { mine.genders[n.toLowerCase()] = g; changed = true; }
      }
    }
    const names = new Set();
    const ref = reference();
    (ref?.scraped.performers || []).concat(mine.query.performers || []).forEach(n => { if (n && !(n.toLowerCase() in mine.genders)) names.add(n); });
    for (const n of names) {
      try {
        const d = await gql(`query($n: String!) { findPerformers(performer_filter: { OR: { aliases: { value: $n, modifier: EQUALS } }, name: { value: $n, modifier: EQUALS } }, filter: { per_page: 1 }) { performers { gender } } }`, { n });
        mine.genders[n.toLowerCase()] = d.findPerformers.performers[0]?.gender || null;
        if (mine.genders[n.toLowerCase()]) changed = true;
      } catch (_) { mine.genders[n.toLowerCase()] = null; }
    }
    if (changed && work === mine && !document.getElementById("swp-apply")) drawSources();
  }

  function recordCard(sourceId, r, i) {
    const picked = work.picked[sourceId] === r;
    const sc = r.scraped;
    return `
      <div class="sw-card ${picked ? "sw-card-picked" : ""}" data-src="${sourceId}" data-i="${i}">
        ${H().thumb(r.thumbnail, "sw-card-thumb")}
        <div class="sw-card-info">
          <div class="sw-card-title">${r.movieIndex ? `<span class="sw-badge sw-badge-idx" title="Scene ${r.movieIndex} on ${esc(r.sourceLabel || "the movie site")}${r.movieTime ? ` (${esc(r.movieTime)})` : ""}">#${r.movieIndex}</span> ` : ""}${esc(sc.title || "(no title)")}${r.matchType === "fingerprint" ? ` <span class="sw-badge">fingerprint match</span>` : ""}</div>
          <div class="sw-card-sub">${esc([r.studioName, sc.date].filter(Boolean).join(" · "))}</div>
          <div class="sw-card-sub">${esc((sc.performers || []).join(", "))}</div>
          <div class="sw-card-sub"><a href="${esc(r.contentUrl)}" target="_blank" rel="noopener">${esc(r.sourceLabel)} ↗</a>${(sc.keywords || []).length ? ` · ${sc.keywords.length} tags` : ""}${r.needsScrape ? (r.movieIndex ? " · click to load this scene" : " · full details load when combined") : ""}${r.movieTime ? ` · ${esc(r.movieTime)}` : ""}</div>
        </div>
        <div class="sw-card-pick">${picked ? "✓" : ""}</div>
      </div>`;
  }

  function drawSources() {
    if (!work) return;
    markTab("search");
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
      const isRef = reference() && work.picked[src.id] === reference() && src.role !== "box";
      const pills = src.role === "group" ? [] : searchPills();
      const searchRow = src.role === "group"
        ? `<input class="sw-input" id="sw-q-${src.id}" placeholder="${esc(siteById(src.id)?.scenePlaceholder || "Scene URL")}" />`
        : src.role === "store"
        ? `<input class="sw-input" id="sw-q-${src.id}" placeholder="Store or clip URL, or title words" value="${esc(term || "")}" />`
        : `<input class="sw-input" id="sw-q-${src.id}" placeholder="Search terms or ${esc(src.label)} scene URL" value="${esc(term || "")}" />`;
      return `
        <div class="sw-src">
          <div class="sw-src-h">${esc(src.label)}${isRef ? ` <span class="sw-badge sw-badge-src" title="The other sources search with what this one found">Source</span>` : ""}
            ${work.picked[src.id] ? `<button class="swp-btn swp-btn-secondary swp-btn-xs sw-unpick" data-src="${src.id}" type="button">Use none</button>` : ""}
          </div>
          ${pills.length ? `<div class="sw-pills" data-src="${src.id}">${pills.map(p => `<button type="button" class="sw-pill sw-pill-${p.kind}" data-v="${esc(p.v)}" title="${esc(p.k)}">${esc(p.v)}</button>`).join("")}</div>` : ""}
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
    if (!work.gendersPending) { work.gendersPending = true; learnGenders().finally(() => { if (work) work.gendersPending = false; }); }
    h.setFooter(`<button id="sw-skip-complete" class="swp-btn swp-btn-secondary" title="Mark this scene done without changing it">Complete without changes</button>
      <button id="sw-continue" class="swp-btn swp-btn-primary" ${ready ? "" : "disabled"}>Combine & review →</button>`);
    document.getElementById("sw-skip-complete").onclick = () => completeScene(work.sceneId);
    h.content().querySelectorAll(".sw-make-movie").forEach(b => b.onclick = () => startGroup(work.sceneId, b.dataset.group));
    // Pills add (or remove) their words in that source's search box.
    h.content().querySelectorAll(".sw-pills").forEach(box => box.querySelectorAll(".sw-pill").forEach(pill => pill.onclick = () => {
      const inp = document.getElementById(`sw-q-${box.dataset.src}`);
      if (/^https?:/i.test(inp.value.trim())) inp.value = "";
      const v = pill.dataset.v, cur = inp.value.trim();
      inp.value = cur.includes(v) ? cur.replace(v, "").replace(/\s+/g, " ").trim() : `${cur} ${v}`.trim();
      pill.classList.toggle("sw-pill-on", inp.value.includes(v));
      inp.focus();
    }));
    h.bindThumbs();

    h.content().querySelectorAll(".sw-card").forEach(c => c.onclick = e => {
      if (e.target.closest("a")) return;
      const src = c.dataset.src;
      const r = work.results[src][+c.dataset.i];
      if (roleOf(src) === "group" && r.needsScrape) { loadMovieScene(src, r); return; }
      const was = work.picked[src];
      work.picked[src] = was === r ? null : r;
      drawSources();
      // A new movie-site scene: the stash-boxes search again with it. A new store
      // pick: boxes without a pick search again.
      if (roleOf(src) === "group" && work.picked[src] && was !== r) autoBoxes().forEach(b => { work.picked[b.id] = null; searchSource(b.id, { auto: true }); });
      else if (roleOf(src) !== "box" && work.picked[src]) autoBoxes().filter(b => !work.picked[b.id]).forEach(b => searchSource(b.id, { auto: true }));
    });
    h.content().querySelectorAll(".sw-unpick").forEach(b => b.onclick = () => { work.picked[b.dataset.src] = null; drawSources(); });
    h.content().querySelectorAll(".sw-go").forEach(b => b.onclick = () => {
      const val = document.getElementById(`sw-q-${b.dataset.src}`).value.trim();
      const src = b.dataset.src;
      if (roleOf(src) === "group") searchSource(src, val ? { scene_url: val } : {});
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
  const studiosOf = r => (r.studioNames?.length ? r.studioNames : [r.studioName]);

  function combine() {
    // Data18's pick comes before AEBN's, so it leads and fills the main fields; AEBN fills what's empty.
    const picks = Object.entries(work.picked).filter(([, r]) => r).sort(([a], [b]) => siteRank(a) - siteRank(b)).map(([, r]) => r);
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
      // Each pick's studios in order (AEBN lists several); core.py uses the first Stash already has.
      studioCandidates: [...studiosOf(lead).slice(1), ...rest.flatMap(studiosOf)].filter(Boolean),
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

  // Server-side results carry the Stash server's own address
  // (localhost:9999); the browser needs this Stash's address.
  const localUrl = u => { try { const x = new URL(u, location.origin); return x.pathname + x.search; } catch (_) { return u; } };

  async function leaveGroup(sceneId, groupId) {
    const d = await gql(`query($id: ID!) { findScene(id: $id) { groups { group { id } scene_index } } }`, { id: sceneId });
    const groups = d.findScene.groups.filter(g => g.group.id !== groupId).map(g => ({ group_id: g.group.id, scene_index: g.scene_index }));
    await gql(`mutation($i: SceneUpdateInput!) { sceneUpdate(input: $i) { id } }`,
      { i: { id: sceneId, groups, custom_fields: { remove: ["workspace_slot_start"] } } });
  }

  async function copyTags(fromId, toId) {
    const d = await gql(`query($a: ID!, $b: ID!) { a: findScene(id: $a) { tags { id } } b: findScene(id: $b) { tags { id } } }`, { a: fromId, b: toId });
    const ids = [...new Set([...d.b.tags.map(t => t.id), ...d.a.tags.map(t => t.id)])];
    await gql(`mutation($i: SceneUpdateInput!) { sceneUpdate(input: $i) { id } }`, { i: { id: toId, tag_ids: ids } });
    return d.a.tags.length;
  }

  function drawDuplicates(sceneId, record, dupes, saved) {
    const h = H();
    markTab("tagging");
    const s = readSession();
    const scene = saved?.sceneId === sceneId ? saved.scene : null;
    // The group actions: only while processing a virtual scene of a group.
    const inGroup = s?.mode === "group" && sceneId !== s.originalId;
    // A single scene (not a movie's virtual scene) gets merge / use-the-duplicate instead of Substitute.
    const single = !inGroup && !(s?.mode === "group");
    const actions = inGroup || single;
    h.content().innerHTML = `
      <div class="sw-dupes">
        <p class="sw-note">⚠ ${dupes.length === 1 ? "This looks like it may already be in Stash" : `${dupes.length} scenes in Stash look like this one`}:</p>
        ${dupes.map(d => `<div class="sw-card sw-dupe" data-id="${d.id}">
            ${H().thumb(d.paths?.screenshot ? localUrl(d.paths.screenshot) : "", "sw-card-thumb")}
            <div class="sw-card-info"><div class="sw-card-title"><a href="/scenes/${d.id}" target="_blank" rel="noopener">${esc(d.title || `Scene ${d.id}`)}</a></div>
              <div class="sw-card-sub">${esc(d.matchReason)} · ${esc((d.performers || []).map(p => p.name).join(", "))}${d.date ? ` · ${esc(d.date)}` : ""}</div>
              ${actions ? `<div class="sw-dupe-actions">
                <button type="button" class="swp-btn swp-btn-secondary swp-btn-xs sw-dupe-copy" title="Add this scene's tags to the scene you're processing, then continue to Tagging">Copy tags to current</button>
                <button type="button" class="swp-btn swp-btn-secondary swp-btn-xs sw-dupe-copydel" title="Add its tags to the scene you're processing, then delete this scene">Copy tags to current and delete duplicate</button>
                ${inGroup ? `<button type="button" class="swp-btn swp-btn-secondary swp-btn-xs sw-dupe-sub" title="Put this scene in the group in place of the virtual scene, and delete the virtual scene">Substitute current with duplicate</button>` : `
                <button type="button" class="swp-btn swp-btn-secondary swp-btn-xs sw-dupe-merge" title="Stash's merge: this scene's files, tags and history move onto the scene you're processing, and this scene is removed">Merge duplicate into current</button>
                <button type="button" class="swp-btn swp-btn-secondary swp-btn-xs sw-dupe-swap" title="Copy the current scene's tags onto this one, delete the current scene, and continue with this one">Use the duplicate instead</button>`}
              </div>
              <div class="sw-dupe-confirm" style="display:none"></div>` : ""}
            </div></div>`).join("")}
        <p class="swp-hint">${inGroup ? "Or keep both: <b>Apply anyway</b> makes this its own scene and leaves the duplicate as it is." : "Or keep both: <b>Apply anyway</b> continues and leaves the other scene as it is."}</p>
      </div>`;
    h.bindThumbs();
    h.setFooter(`<button id="sw-dupe-back" class="swp-btn swp-btn-secondary">← Back</button>
      <button id="sw-dupe-go" class="swp-btn swp-btn-primary">Apply anyway →</button>`);
    document.getElementById("sw-dupe-back").onclick = () => { if (saved) { work = saved; drawSources(); } else renderSources(sceneId); };
    document.getElementById("sw-dupe-go").onclick = () => openApply(sceneId, record, saved);
    if (!actions) return;

    const card = btn => btn.closest(".sw-dupe");
    const busyRun = async (label, fn) => {
      setBusy(true); h.setError(""); h.setStatus(label);
      try { await fn(); } catch (e) { h.setError(e.message); } finally { setBusy(false); h.setStatus(""); }
    };
    // A confirm row inside the card (no browser dialogs).
    const confirmIn = (btn, html, onYes) => {
      const box = card(btn).querySelector(".sw-dupe-confirm");
      box.innerHTML = `${html} <button type="button" class="swp-btn swp-btn-primary swp-btn-xs sw-yes">Yes, do it</button>
        <button type="button" class="swp-btn swp-btn-secondary swp-btn-xs sw-no">Cancel</button>`;
      box.style.display = "";
      box.querySelector(".sw-no").onclick = () => { box.style.display = "none"; };
      box.querySelector(".sw-yes").onclick = () => onYes(box);
    };

    h.content().querySelectorAll(".sw-dupe-copy").forEach(b => b.onclick = () => busyRun("Copying tags…", async () => {
      await copyTags(card(b).dataset.id, sceneId);
      openApply(sceneId, record, saved);
    }));

    h.content().querySelectorAll(".sw-dupe-copydel").forEach(b => b.onclick = () => {
      const dupId = card(b).dataset.id;
      confirmIn(b, `Copy its tags here, then delete scene ${dupId}?
        <label class="swp-item-label"><input type="checkbox" class="sw-delfile" /> <span>Also delete its file from disk (otherwise a library scan adds it back)</span></label>`,
        box => busyRun("Copying tags and deleting the duplicate…", async () => {
          await copyTags(dupId, sceneId);
          const delFile = box.querySelector(".sw-delfile").checked;
          await gql(`mutation($i: SceneDestroyInput!) { sceneDestroy(input: $i) }`,
            { i: { id: dupId, delete_file: delFile, delete_generated: true } });
          openApply(sceneId, record, saved);
        }));
    });

    h.content().querySelectorAll(".sw-dupe-merge").forEach(b => b.onclick = () => {
      const dupId = card(b).dataset.id;
      confirmIn(b, `Merge scene ${dupId} into this one? Its files, tags and play history move here and scene ${dupId} is removed. No file is deleted.`,
        () => busyRun("Merging…", async () => {
          await gql(`mutation($i: SceneMergeInput!) { sceneMerge(input: $i) { id } }`,
            { i: { source: [dupId], destination: sceneId, play_history: true, o_history: true } });
          // A merge removes the source scene's generated images; make this scene's again.
          gql(`mutation($i: GenerateMetadataInput!) { metadataGenerate(input: $i) }`,
            { i: { sceneIDs: [sceneId], sprites: true, overwrite: false } }).catch(() => {});
          openApply(sceneId, record, saved);
        }));
    });

    h.content().querySelectorAll(".sw-dupe-swap").forEach(b => b.onclick = () => {
      const dupId = card(b).dataset.id;
      confirmIn(b, `Copy this scene's tags onto scene ${dupId}, delete this scene, and continue with ${dupId}?
        <label class="swp-item-label"><input type="checkbox" class="sw-delfile" /> <span>Also delete this scene's file from disk (otherwise a library scan adds it back)</span></label>`,
        box => busyRun("Switching to the duplicate…", async () => {
          await copyTags(sceneId, dupId);
          const delFile = box.querySelector(".sw-delfile").checked;
          await gql(`mutation($i: SceneDestroyInput!) { sceneDestroy(input: $i) }`,
            { i: { id: sceneId, delete_file: delFile, delete_generated: true } });
          const cur = readSession();
          if (cur?.mode === "scenes") writeSession({ ...cur, ids: cur.ids.map(x => x === sceneId ? dupId : x) });
          lastApply = null;
          openPanel(dupId, () => checkThenApplyNoDupes(dupId, record));
        }));
    });

    h.content().querySelectorAll(".sw-dupe-sub").forEach(b => b.onclick = () => {
      const dupId = card(b).dataset.id;
      confirmIn(b, `Put scene ${dupId} in the group in place of this virtual scene, and delete the virtual scene?`,
        () => busyRun("Substituting…", async () => {
          const vs = await virtualScenes(s.groupId);
          const v = vs.find(x => x.id === sceneId);
          if (!v) throw new Error("Couldn't find this virtual scene in the group.");
          const d = await gql(`query($id: ID!) { findScene(id: $id) { groups { group { id } scene_index } } }`, { id: dupId });
          const groups = d.findScene.groups.filter(g => g.group.id !== s.groupId).map(g => ({ group_id: g.group.id, scene_index: g.scene_index }));
          await gql(`mutation($i: SceneUpdateInput!) { sceneUpdate(input: $i) { id } }`, { i: {
            id: dupId, groups: [...groups, { group_id: s.groupId, scene_index: v.index }],
            custom_fields: { partial: { workspace_slot_start: String(v.start) } } } });
          await gql(`mutation($id: ID!) { sceneDestroy(input: { id: $id }) }`, { id: sceneId });
          // Carry on with the real scene in that slot, with the same picks.
          writeSession({ ...readSession(), targetId: dupId });
          lastApply = null;
          openPanel(dupId, () => checkThenApplyNoDupes(dupId, record));
        }));
    });
  }

  // Straight to Tagging for a scene we already know is the right one.
  function checkThenApplyNoDupes(sceneId, record) {
    work = null;
    openApply(sceneId, record, null);
  }

  let lastApply = null;
  async function openApply(sceneId, record, saved) {
    lastApply = { sceneId, record, saved };
    markTab("tagging");
    const scene = saved?.sceneId === sceneId ? saved.scene : await loadScene(sceneId);
    const settings = await readSettings().catch(() => ({}));
    await SS().applyRecord(sceneId, record, {
      // Virtual scenes keep their group-style title ("Heatwave #2 - Scene 1")
      // when that setting is on; tick Title on the apply screen to override.
      skipFields: settings.keepVirtualTitles && isVirtual(scene) ? ["title"] : [],
      skipMale: settings.skipMalePerformers,
      // zzz-upload starts ticked when nothing came from stashdb.org (other
      // stash-boxes don't count), so the scene can be submitted there later.
      // The scene's own stash IDs count too (e.g. tagging by hand later).
      addZzzUploadTag: [...(record.stashIds || []), { endpoint: record.endpoint || "" }, ...(scene?.stash_ids || [])]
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

  // After Apply: what the scene has now, then Complete Scene (or back).
  // Whole years between two YYYY-MM-DD dates; null when either is missing.
  function ageAt(birth, on) {
    const b = /^(\d{4})-(\d{2})-(\d{2})/.exec(birth || ""), d = /^(\d{4})-(\d{2})-(\d{2})/.exec(on || "");
    if (!b || !d) return null;
    let a = +d[1] - +b[1];
    if (+d[2] < +b[2] || (+d[2] === +b[2] && +d[3] < +b[3])) a--;
    return a >= 0 && a < 120 ? a : null;
  }

  async function renderApplied(sceneId, opts = {}) {
    const h = H();
    markTab("review");
    h.steps(null); h.setStatus(""); h.setError("");
    let sc = null;
    try {
      sc = (await gql(`query($id: ID!) { findScene(id: $id) { title date details organized urls
        studio { name } performers { name birthdate } tags { name } stash_ids { endpoint stash_id } paths { screenshot } } }`, { id: sceneId })).findScene;
    } catch (_) { /* summary is optional */ }
    const row = (k, v) => v ? `<tr><th>${k}</th><td>${v}</td></tr>` : "";
    // One item as text; two or more as a bulleted list.
    const list = items => items.length > 1 ? `<ul class="sw-summary-list">${items.map(x => `<li>${x}</li>`).join("")}</ul>` : (items[0] || "");
    h.content().innerHTML = `
      ${opts.review ? `<div class="sw-h">What this scene has now${isDone(await loadScene(sceneId).catch(() => null)) ? ` <span class="sw-ok">✓ complete</span>` : ""}</div>` : `<div class="swp-success">✓ Saved to the scene.</div>`}
      ${sc ? `<div class="sw-summary">
        ${sc.paths?.screenshot ? `<img class="sw-summary-cover" src="${esc(sc.paths.screenshot)}&t=${Date.now()}" alt="">` : ""}
        <table class="sw-table sw-summary-table">
          ${row("Title", esc(sc.title))}${row("Date", esc(sc.date))}${row("Studio", esc(sc.studio?.name))}
          ${row("Performers", list(sc.performers.map(p => esc(p.name) + (ageAt(p.birthdate, sc.date) != null ? ` (Age at Release: ${ageAt(p.birthdate, sc.date)})` : ""))))}
          ${row("Tags", list(sc.tags.map(t => esc(t.name))))}
          ${row("URLs", list(sc.urls.map(u => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a>`)))}
          ${row("Stash IDs", list(sc.stash_ids.map(x => `${esc(x.endpoint.replace(/^https?:\/\//, "").replace(/\/graphql$/, ""))}: ${esc(x.stash_id)}`)))}
          ${row("Organized", sc.organized ? "Yes" : "")}
          ${row("Description", esc((sc.details || "").slice(0, 300)) + ((sc.details || "").length > 300 ? "…" : ""))}
        </table></div>` : ""}
      <p class="swp-hint">Looks right? <b>Complete Scene</b> marks it done and moves on. <b>Back to tagging</b> reopens the apply screen.</p>`;
    h.setFooter(`<button id="sw-again" class="swp-btn swp-btn-secondary">${opts.review && lastApply?.sceneId !== sceneId ? "← Tagging" : "← Back to tagging"}</button>
      <button id="sw-complete2" class="swp-btn swp-btn-primary">Complete Scene →</button>`);
    ownInboxFile(sceneId).then(c => {
      const t = document.querySelector(".sw-summary-table");
      if (!c || !t) return;
      const to = (c.scene.custom_fields || {})[MOVE_TO_FIELD];
      const tr = document.createElement("tr");
      tr.innerHTML = `<th>File</th><td>${esc(c.file.basename)}<br>${
        !to ? `<span class="sw-todo">in the inbox; you'll be asked where it goes on Complete Scene</span>`
        : to === "inbox" ? `<span class="sw-muted">stays in the inbox</span>`
        : `→ <b>${esc(to)}</b> <span class="sw-muted">(moved on Complete Scene)</span>`}
        <button type="button" class="swp-btn swp-btn-secondary swp-btn-xs" id="sw-move-change">📁 ${to ? "Change folder" : "Choose folder"}…</button></td>`;
      t.prepend(tr);
      document.getElementById("sw-move-change").onclick = async () => { await offerMove(c, { pick: true }); renderApplied(sceneId, opts); };
    }).catch(() => {});
    document.getElementById("sw-again").onclick = () => {
      openTagging(sceneId);
    };
    document.getElementById("sw-complete2").onclick = () => completeScene(sceneId);
    // Start at the top (the panel keeps the apply screen's scroll position);
    // again once the cover has loaded and changed the height.
    const toTop = () => { for (let el = h.content(); el; el = el.parentElement) if (el.scrollTop) el.scrollTop = 0; };
    toTop();
    document.querySelector(".sw-summary-cover")?.addEventListener("load", toTop, { once: true });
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

    // Inbox file? Use the folder picked before Review, or ask now.
    try {
      const c = await moveCandidate(sceneId);
      const to = c && (c.scene.custom_fields || {})[MOVE_TO_FIELD];
      if (c && to && to !== "inbox") {
        await runTask("Move Enqueue", { scene_id: c.scene.id, file_id: c.file.id, dest_dir: to, check_times: c.checkTimes });
        await gql(`mutation($i: SceneUpdateInput!) { sceneUpdate(input: $i) { id } }`,
          { i: { id: c.scene.id, custom_fields: { remove: [MOVE_TO_FIELD] } } });
        pollMoves(true);
      } else if (c && !to) await offerMove(c);
    } catch (e) { h.setError(`Couldn't move the file: ${e.message}`); }

    const s = readSession();
    if (s?.mode === "group") {
      const vs = await virtualScenes(s.groupId);
      // Refresh Stash's thumbnail for this scene's marker on the original.
      const v = vs.find(x => x.id === sceneId);
      if (v) generateMarkerThumbs(s.originalId);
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

  // ── Move from inbox to library (mover.py) ──────────────────────────────────
  //
  // On Complete Scene: if the scene's file is in the inbox, ask where it goes
  // (always confirmed; "Leave in inbox" is fine). A virtual scene has no file:
  // its movie's file is offered once every scene of the movie is complete.
  // The copy runs in a background worker on the Stash server; this panel
  // only shows its progress (from the tag __stashworkspace_moves__).

  const MOVES_TAG = "__stashworkspace_moves__";
  const stripName = n => String(n || "").replace(/[\\/:*?"<>|]/g, "").trim().replace(/^\.+|\.+$/g, "");
  const gb = n => n == null ? "?" : `${(n / 1024 ** 3).toFixed(n >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
  const under = (p, root) => !!p && (p === root || p.startsWith(root.replace(/\/$/, "") + "/"));

  async function moveSettings() {
    const c = (await readSettings()).raw;
    const clean = (v, d) => (String(v || "").trim().replace(/\/+$/, "") || d);
    return { inbox: clean(c.inboxPath, "/inbox"), library: clean(c.libraryRoot, "/data"), movies: clean(c.moviesRoot, "/data/movies") };
  }

  // What to offer after `sceneId` is completed: { scene, file, checkTimes, title, group } or null.
  async function moveCandidate(sceneId) {
    const ms = await moveSettings();
    const s = readSession();
    let target = await loadScene(sceneId);
    let checkTimes = [];
    if (s?.mode === "group" && sceneId !== s.originalId && isVirtual(target)) {
      // The movie's file moves only when every one of its scenes is done.
      const vs = await virtualScenes(s.groupId);
      if (!vs.length || vs.some(v => !isDone(v))) return null;
      target = await loadScene(s.originalId);
      checkTimes = vs.filter(v => !v.substitute).map(v => v.start);
    } else if (s?.mode === "group" && sceneId === s.originalId) {
      const vs = await virtualScenes(s.groupId);
      if (vs.some(v => !isDone(v))) return null;
      checkTimes = vs.filter(v => !v.substitute).map(v => v.start);
    }
    const file = (target.files || [])[0];
    if (!file || !under(file.path, ms.inbox)) return null;
    const g = (target.groups || [])[0]?.group || null;
    return { scene: target, file, checkTimes, group: g, ms };
  }

  // "Move it now", from the Start page or the Review screen: the scene's own
  // file (or, for a virtual scene, its movie's file), whether or not it's done.
  async function manualMoveCandidate(sceneId) {
    const ms = await moveSettings();
    const s = readSession();
    let target = await loadScene(sceneId);
    let checkTimes = [];
    if (s?.mode === "group" && (isVirtual(target) || sceneId === s.originalId)) {
      if (isVirtual(target)) target = await loadScene(s.originalId);
      try { checkTimes = (await virtualScenes(s.groupId)).filter(v => !v.substitute).map(v => v.start); } catch (_) {}
    }
    const file = (target.files || [])[0];
    if (!file || !under(file.path, ms.inbox)) return null;
    const g = (target.groups || []).find(x => x.scene_index === 99)?.group || (target.groups || [])[0]?.group || null;
    return { scene: target, file, checkTimes, group: g, ms };
  }

  // The scene's own file, if it's in the inbox (not a virtual scene's movie).
  async function ownInboxFile(sceneId) {
    const ms = await moveSettings();
    const target = await loadScene(sceneId);
    const file = (target.files || [])[0];
    if (!file || !under(file.path, ms.inbox)) return null;
    const g = (target.groups || []).find(x => x.scene_index === 99)?.group || (target.groups || [])[0]?.group || null;
    return { scene: target, file, checkTimes: [], group: g, ms };
  }

  // After Apply: an inbox file gets its folder picked now, so Review shows it.
  async function afterApply(sceneId) {
    try {
      const c = await ownInboxFile(sceneId);
      if (c && !(c.scene.custom_fields || {})[MOVE_TO_FIELD]) {
        const s = readSession();
        if (s?.mode === "group" && s.originalId === sceneId) {
          try { c.checkTimes = (await virtualScenes(s.groupId)).filter(v => !v.substitute).map(v => v.start); } catch (_) {}
        }
        await offerMove(c, { pick: true });
      }
    } catch (e) { H().setError(e.message); }
    renderApplied(sceneId);
  }

  async function moveNow(sceneId, back) {
    const h = H();
    try {
      const c = await manualMoveCandidate(sceneId);
      if (!c) { h.setError("This scene's file isn't in the inbox."); return; }
      await offerMove(c);
      back();
    } catch (e) { h.setError(e.message); }
  }

  // The last 5 folders picked for scenes that aren't movies (plugin setting
  // recentMoveFolders, newest first), offered as shortcuts in the folder picker.
  const RECENT_MAX = 5;
  async function recentFolders() {
    try {
      const raw = (await readSettings()).raw.recentMoveFolders;
      const list = Array.isArray(raw) ? raw : JSON.parse(raw || "[]");
      return list.filter(x => typeof x === "string" && x).slice(0, RECENT_MAX);
    } catch (_) { return []; }
  }
  async function rememberFolder(dir) {
    try {
      dir = String(dir).replace(/\/+$/, "");
      const list = [dir, ...(await recentFolders()).filter(x => x !== dir)].slice(0, RECENT_MAX);
      const cur = (await readSettings()).raw;
      await gql(`mutation C($id: ID!, $input: Map!) { configurePlugin(plugin_id: $id, input: $input) }`,
        { id: PLUGIN_ID, input: { ...cur, recentMoveFolders: JSON.stringify(list) } });
    } catch (_) { /* a shortcut list; never block the move */ }
  }

  // /data/movies/<Title> (<Year>) for a scene in a movie group.
  async function suggestedFolder(c) {
    const chosen = (c.scene?.custom_fields || {})[FOLDER_FIELD];
    if (chosen) return chosen;
    if (!c.group) return c.ms.library;
    let date = null;
    try { date = (await gql(`query($id: ID!) { findGroup(id: $id) { date } }`, { id: c.group.id })).findGroup?.date; } catch (_) {}
    const year = (date || "").slice(0, 4);
    return `${c.ms.movies}/${stripName(c.group.name)}${year ? ` (${year})` : ""}`;
  }

  // Resolves when you've chosen: true = queued, false = left in the inbox.
  // opts.pick: only choose (saved on the scene for Complete Scene), don't move.
  function offerMove(c, opts = {}) {
    return new Promise(async resolve => {
      const h = H();
      markTab(null);
      let path = await suggestedFolder(c);
      const recent = c.group ? [] : await recentFolders();
      const done = v => { h.setFooter(null); resolve(v); };
      const draw = async () => {
        h.setError("");
        h.content().innerHTML = `<p class="swp-hint">Loading folders…</p>`;
        let b;
        try { b = await runTask("Move Browse", { path }); } catch (e) { h.setError(e.message); b = { path, exists: false, dirs: [], root: c.ms.library }; }
        path = b.path;
        const crumbs = []; let acc = "";
        for (const part of path.split("/").filter(Boolean)) {
          acc += `/${part}`;
          crumbs.push(under(acc, b.root) ? `<a href="#" class="sw-crumb" data-p="${esc(acc)}">${esc(part)}</a>` : esc(part));
        }
        h.content().innerHTML = `
          <div class="sw-move">
            <div class="sw-h">${opts.pick ? "Where does this file go?" : "Move to the library"}</div>
            <p class="swp-hint"><b>${esc(c.file.basename)}</b> (${gb(c.file.size)}) is in the inbox.${c.checkTimes.length ? ` It's the movie for ${c.checkTimes.length} virtual scenes, which are all complete; their links keep working after the move.` : ""} Pick its folder:</p>
            ${recent.length ? `<div class="sw-recent"><span class="sw-muted">Recent:</span>
              ${recent.map(r => `<button type="button" class="swp-btn swp-btn-secondary swp-btn-xs sw-recent-dir" data-p="${esc(r)}" title="${esc(r)}">📁 ${esc(r.replace(/^\/data\//, ""))}</button>`).join("")}</div>` : ""}
            <div class="sw-move-path"><input class="sw-input" id="sw-move-path" value="${esc(path)}" />
              <button type="button" class="swp-btn swp-btn-secondary swp-btn-xs" id="sw-move-go">Go</button></div>
            <div class="sw-crumbs">/${crumbs.join(" / ")}</div>
            ${b.exists ? `<div class="sw-dirs">
                ${path !== b.root ? `<button type="button" class="sw-dir" data-p="${esc(path.replace(/\/[^/]+$/, "") || "/")}">↑ ..</button>` : ""}
                ${b.dirs.map(d => `<button type="button" class="sw-dir" data-p="${esc(path + "/" + d)}">📁 ${esc(d)}</button>`).join("") || `<span class="sw-muted">No subfolders.</span>`}
              </div>
              <p class="sw-muted">${gb(b.free)} free here.</p>`
            : `<p class="sw-note">This folder doesn't exist yet; it's created when the move starts.</p>`}
            <div class="sw-move-new"><input class="sw-input" id="sw-move-newname" placeholder="New folder name" />
              <button type="button" class="swp-btn swp-btn-secondary swp-btn-xs" id="sw-move-mkdir" ${b.exists ? "" : "disabled"}>New folder</button></div>
            <p class="swp-hint">${opts.pick ? "Nothing moves yet: the folder shows on Review, and the file is moved when you click Complete Scene." : "It's copied in the background and checked before the inbox file is removed; you can keep working or leave this page."}</p>
          </div>`;
        h.content().querySelectorAll(".sw-dir, .sw-crumb, .sw-recent-dir").forEach(el => el.onclick = e => { e.preventDefault(); path = el.dataset.p; draw(); });
        document.getElementById("sw-move-go").onclick = () => { path = document.getElementById("sw-move-path").value.trim(); draw(); };
        document.getElementById("sw-move-mkdir").onclick = async () => {
          const name = document.getElementById("sw-move-newname").value;
          try { const r = await runTask("Move Mkdir", { parent: path, name }); path = r.path; draw(); } catch (e) { h.setError(e.message); }
        };
        h.setFooter(`<button id="sw-move-leave" class="swp-btn swp-btn-secondary">Leave in inbox</button>
          <button id="sw-move-ok" class="swp-btn swp-btn-primary">${opts.pick ? "Use this folder" : "Move to"} ${esc(path.split("/").pop() || path)} →</button>`);
        const savePick = v => gql(`mutation($i: SceneUpdateInput!) { sceneUpdate(input: $i) { id } }`,
          { i: { id: c.scene.id, custom_fields: { partial: { [MOVE_TO_FIELD]: v } } } });
        document.getElementById("sw-move-leave").onclick = async () => {
          if (opts.pick) { try { await savePick("inbox"); } catch (e) { return h.setError(e.message); } }
          done(false);
        };
        document.getElementById("sw-move-ok").onclick = async () => {
          const dest = document.getElementById("sw-move-path").value.trim() || path;
          if (!c.group) rememberFolder(dest);
          if (opts.pick) { try { await savePick(dest); done(dest); } catch (e) { h.setError(e.message); } return; }
          try {
            setBusy(true);
            await runTask("Move Enqueue", { scene_id: c.scene.id, file_id: c.file.id, dest_dir: dest, check_times: c.checkTimes });
            pollMoves(true);
            done(true);
          } catch (e) { h.setError(e.message); }
          finally { setBusy(false); }
        };
      };
      draw();
    });
  }

  // ── Moves status (read from the tag; the worker keeps it current) ──────────

  let moves = { jobs: [] };
  let movesTimer = null;
  async function readMoves() {
    try {
      const d = await gql(`query($q: String) { findTags(filter: { q: $q, per_page: 5 }) { tags { name description } } }`, { q: MOVES_TAG });
      const t = d.findTags.tags.find(x => x.name === MOVES_TAG);
      moves = t?.description ? JSON.parse(t.description) : { jobs: [] };
    } catch (_) { /* keep the last */ }
    drawMovesButton();
    if (document.getElementById("sw-moves")) drawMoves();
    return moves;
  }
  const activeMoves = () => (moves.jobs || []).filter(j => ["queued", "copying", "verifying", "scanning", "finishing"].includes(j.state));
  function pollMoves(now) {
    clearTimeout(movesTimer);
    const tick = async () => { await readMoves(); movesTimer = setTimeout(tick, activeMoves().length ? 3000 : 30000); };
    if (now) tick(); else movesTimer = setTimeout(tick, 3000);
  }
  // Once per page: the server marks moves a restart cut short as failed.
  let movesChecked = false;
  function checkMovesOnce() {
    if (movesChecked) return;
    movesChecked = true;
    runTask("Move Status", {}).catch(() => {}).finally(() => pollMoves(true));
  }

  function moveSummary() {
    const a = activeMoves(), failed = (moves.jobs || []).filter(j => j.state === "failed");
    if (!a.length && !failed.length) return (moves.jobs || []).length ? "Moves ✓" : "";
    const cur = a.find(j => j.state !== "queued");
    const pct = cur && cur.size ? Math.floor(100 * (cur.copied || 0) / cur.size) : null;
    return [cur ? `Moving ${cur.state === "copying" ? `${pct}%` : cur.state}` : a.length ? `${a.length} queued` : "",
      failed.length ? `⚠ ${failed.length} failed` : ""].filter(Boolean).join(" · ");
  }
  function drawMovesButton() {
    const bar = document.getElementById("swp-wsbar");
    if (!bar) return;
    let b = document.getElementById("sw-moves-btn");
    const label = moveSummary();
    if (!label) { b?.remove(); return; }
    if (!b) {
      b = document.createElement("button");
      b.id = "sw-moves-btn"; b.type = "button"; b.className = "swp-btn swp-btn-secondary";
      b.onclick = () => drawMoves();
      bar.insertBefore(b, bar.firstChild);
    }
    b.textContent = label;
    b.classList.toggle("sw-moves-bad", label.includes("⚠"));
  }

  function drawMoves() {
    const h = H();
    markTab(null);
    const jobs = (moves.jobs || []).slice().reverse();
    const row = j => {
      const pct = j.size ? Math.floor(100 * (j.copied || 0) / j.size) : 0;
      const state = { queued: "Queued", copying: `Copying ${pct}%`, verifying: "Verifying the copy", scanning: "Stash is scanning it",
        finishing: "Setting it as the scene's file", done: "✓ Done", failed: j.interrupted ? "⚠ Interrupted" : "⚠ Failed" }[j.state] || j.state;
      return `<div class="sw-move-job sw-move-${j.state}">
        <div><b>${esc(j.src.split("/").pop())}</b> <span class="sw-muted">${gb(j.size)} · scene <a href="/scenes/${esc(j.sceneId)}" target="_blank" rel="noopener">${esc(j.sceneId)}</a></span></div>
        <div class="sw-muted">→ ${esc(j.destDir)}</div>
        ${j.state === "copying" ? `<div class="sw-bar"><div style="width:${pct}%"></div></div>` : ""}
        <div class="sw-move-state">${state}${j.error ? ` <span class="sw-note">${esc(j.error)}</span>` : ""}</div>
        ${j.state === "failed" || j.state === "done" ? `<div class="sw-move-actions">
          ${j.state === "failed" ? `<button type="button" class="swp-btn swp-btn-primary swp-btn-xs sw-move-retry" data-id="${j.id}">Retry</button>` : ""}
          <button type="button" class="swp-btn swp-btn-secondary swp-btn-xs sw-move-dismiss" data-id="${j.id}">Dismiss</button></div>` : ""}
      </div>`;
    };
    h.content().innerHTML = `<div id="sw-moves"><div class="sw-h">Moves to the library</div>
      ${jobs.length ? jobs.map(row).join("") : `<p class="sw-muted">No moves.</p>`}
      <p class="swp-hint">A failed or interrupted move never removes the inbox file. Retry copies it again from the start.</p></div>`;
    h.setFooter(null);
    h.content().querySelectorAll(".sw-move-retry").forEach(b => b.onclick = async () => {
      try { await runTask("Move Retry", { job_id: b.dataset.id }); pollMoves(true); } catch (e) { h.setError(e.message); }
    });
    h.content().querySelectorAll(".sw-move-dismiss").forEach(b => b.onclick = async () => {
      try { await runTask("Move Dismiss", { job_id: b.dataset.id }); pollMoves(true); } catch (e) { h.setError(e.message); }
    });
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
        <div class="sw-sub">Move to the library</div>
        <label class="sw-field">Inbox folder (files here are offered a move on Complete Scene)
          <input class="sw-input" id="sw-set-inbox" value="${esc(st.raw.inboxPath || "/inbox")}" /></label>
        <label class="sw-field">Library folder (destinations are picked under it)
          <input class="sw-input" id="sw-set-lib" value="${esc(st.raw.libraryRoot || "/data")}" /></label>
        <label class="sw-field">Movies folder (a movie's file is pre-filled as &lt;movies&gt;/&lt;Title&gt; (&lt;Year&gt;))
          <input class="sw-input" id="sw-set-movies" value="${esc(st.raw.moviesRoot || "/data/movies")}" /></label>
        <label class="sw-field">Free space to keep in the destination (GB)
          <input class="sw-input" id="sw-set-free" type="number" min="0" value="${esc(st.raw.moveMinFreeGB ?? 10)}" /></label>
        <div class="sw-sub">Set up movie</div>
        <label class="sw-field">ThePornDB API key (searched when Data18 and AEBN have no confident match)
          <input class="sw-input" id="sw-set-tpdb" type="password" autocomplete="off" value="${esc(st.raw.tpdbApiKey || "")}" /></label>
        <div class="sw-sub">Start</div>
        <label class="swp-item-label"><input type="checkbox" id="sw-set-start" ${st.skipStartPage ? "" : "checked"} />
          <span>Show the Start page when a scene can't be routed automatically</span></label>
        <div class="sw-sub">Apply screen defaults</div>
        <label class="swp-item-label"><input type="checkbox" id="sw-set-male" ${st.skipMalePerformers ? "" : "checked"} />
          <span>Add male performers (when unticked, male performers start unticked)</span></label>
        <label class="swp-item-label"><input type="checkbox" id="sw-set-org" ${st.markOrganizedDefault ? "checked" : ""} /><span>Mark Organized</span></label>
        <label class="swp-item-label"><input type="checkbox" id="sw-set-zzz" ${st.addZzzUploadTagDefault ? "checked" : ""} />
          <span>Add zzz-upload even when the scene is on StashDB (it is always ticked when it isn't)</span></label>
        <div class="sw-sub">Sources</div>
        ${plugins.length ? plugins.map(p => `<div class="sw-src-plugin"><b>${esc(p)}</b>: ${srcs.filter(x => x.plugin === p).map(x => `${esc(x.label)} ${x.available ? "✓" : "✗"}`).join(", ")}</div>`).join("")
          : `<p class="sw-note">No source plugins installed. Install StashWorkspace - Data18, - AEBN, - Stash-box or - Store Sites.</p>`}
        <p class="sw-muted">Source settings (proxies) are under Settings → Plugins for each source plugin. Stash-boxes come from Settings → Metadata Providers.</p>
        ${(SS().extraTabs?.() || []).map(t => `<button type="button" class="swp-btn swp-btn-secondary sw-set-extra" data-tab="${esc(t.id)}">${esc(t.label)} ›</button>`).join(" ")}
      </div>`;
    h.content().querySelectorAll(".sw-set-extra").forEach(b => b.onclick = () => {
      h.setError(""); h.setFooter(null);
      (SS().extraTabs?.() || []).find(t => t.id === b.dataset.tab)?.render(_sceneId, h);
    });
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
          skipStartPage: !document.getElementById("sw-set-start").checked,
          inboxPath: document.getElementById("sw-set-inbox").value.trim() || "/inbox",
          libraryRoot: document.getElementById("sw-set-lib").value.trim() || "/data",
          moviesRoot: document.getElementById("sw-set-movies").value.trim() || "/data/movies",
          moveMinFreeGB: Number(document.getElementById("sw-set-free").value) || 0,
          tpdbApiKey: document.getElementById("sw-set-tpdb").value.trim(),
          markOrganizedDefault: document.getElementById("sw-set-org").checked,
          addZzzUploadTagDefault: document.getElementById("sw-set-zzz").checked,
        } });
        sourcesList = null; // pick up newly installed source plugins too
        h.setStatus("Saved."); setTimeout(() => h.setStatus(""), 1500);
      } catch (e) { h.setError(e.message); }
    };
  }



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
          return firstScreen(scene).then(f => openPanel(id, f));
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

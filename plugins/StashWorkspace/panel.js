// panel.js -- StashWorkspace's docked panel and Compare & Apply screen.
// Moved from SuperScrape 0.26.2 (panel shell, dock, apply screen, TagChips
// tag picker, performer/studio pickers, delete confirm) so StashWorkspace no
// longer depends on SuperScrape. Exposes window.StashWorkspacePanel, which
// StashWorkspace.js drives; source plugins can add tabs with addTab().

(function () {
  "use strict";
  if (window.StashWorkspacePanel) return;

  const PLUGIN_ID = "StashWorkspace";
  const MODAL_ID = "swp-modal-overlay";

  // ── Utilities ──────────────────────────────────────────────────────────────

  function getSceneId()  { const m = window.location.pathname.match(/^\/scenes\/(\d+)/); return m ? m[1] : null; }
  function isScenePage() { return !!getSceneId(); }
  function getModal()    { return document.getElementById(MODAL_ID); }
  function getContent()  { return document.getElementById("swp-content"); }

  function normalize(s) {
    return String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g,"&amp;").replace(/</g,"&lt;")
      .replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  }


  function siteLabel(site) { return site || "?"; }

  function toBrowserUrl(url) {
    if (!url) return url;
    const u = new URL(url, window.location.origin);
    return u.pathname + u.search;
  }

  // Shared hover-enlarge thumbnail markup (mirrors IWantClipsStashDB.js/
  // ManyVidsStashDB.js's .*-thumb-wrap/#*-hover-preview pattern).
  function thumbWithHover(url, thumbClass) {
    if (!url) return `<div class="${thumbClass} swp-no-img"></div>`;
    return `<div class="swp-thumb-wrap" data-full="${esc(url)}">
      <img class="${thumbClass}" src="${esc(url)}" alt="">
    </div>`;
  }

  function bindThumbHovers() {
    document.querySelectorAll(".swp-thumb-wrap[data-full]").forEach(wrap => {
      wrap.addEventListener("mouseenter", () => showHoverPreview(wrap));
      wrap.addEventListener("mouseleave", hideHoverPreview);
      wrap.addEventListener("pointerdown", hideHoverPreview);
    });
    // A click can redraw the list and remove the thumbnail under the mouse,
    // so its mouseleave never fires and the preview would stay up. Hide it
    // whenever the pointer isn't over a thumbnail, and on scroll.
    if (!bindThumbHovers.guard) {
      bindThumbHovers.guard = true;
      document.addEventListener("mousemove", e => {
        const p = document.getElementById("swp-hover-preview");
        if (p && p.style.display === "block" && !e.target.closest?.(".swp-thumb-wrap[data-full]")) hideHoverPreview();
      }, { passive: true });
      document.addEventListener("scroll", hideHoverPreview, { passive: true, capture: true });
    }
  }

  function showHoverPreview(wrapEl) {
    const preview = document.getElementById("swp-hover-preview");
    if (!preview) return;
    const url = wrapEl.dataset.full;
    if (!url) return;
    preview.querySelector("img").src = url;
    const rect = wrapEl.getBoundingClientRect();
    preview.style.left = `${rect.right + 8}px`;
    preview.style.top = `${rect.top}px`;
    preview.style.display = "block";
    // No room on the right (panel docked right): show it left of the thumbnail.
    const width = preview.offsetWidth;
    if (rect.right + 8 + width > window.innerWidth) {
      preview.style.left = `${Math.max(0, rect.left - 8 - width)}px`;
    }
  }

  function hideHoverPreview() {
    const preview = document.getElementById("swp-hover-preview");
    if (preview) preview.style.display = "none";
  }

  function setStatus(msg) {
    const el = document.getElementById("swp-status");
    if (!el) return;
    el.textContent = msg;
    el.style.display = msg ? "block" : "none";
  }

  function setError(msg) {
    const el = document.getElementById("swp-error");
    if (!el) return;
    el.textContent = msg ? `⚠ ${msg}` : "";
    el.style.display = msg ? "block" : "none";
  }

  // ── GraphQL (local Stash) ──────────────────────────────────────────────────

  async function gql(query, variables = {}) {
    const resp = await fetch("/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ query, variables }),
    });
    const json = await resp.json();
    if (json.errors) throw new Error(json.errors.map(e => e.message).join("; "));
    return json.data;
  }


  // Defaults for the apply screen's checkboxes (StashWorkspace's settings).
  async function readConfig() {
    const data = await gql(`{ configuration { plugins } }`);
    const cfg = (data.configuration.plugins || {})[PLUGIN_ID] || {};
    return { markOrganizedDefault: !!cfg.markOrganizedDefault, addZzzUploadTagDefault: !!cfg.addZzzUploadTagDefault };
  }

  function renderStepTracker() {
    const el = document.getElementById("swp-steps");
    if (el) { el.style.display = "none"; el.innerHTML = ""; }
  }

  async function bumpLastUsed() { /* known stores live in the store-sites source now */ }

  // ── Fetch current scene (extended with files.fingerprints for phash-based
  // duplicate detection -- neither source plugin needed this) ───────────────

  async function fetchCurrentScene(sceneId) {
    const data = await gql(`
      query FindScene($id: ID!) {
        findScene(id: $id) {
          id title date details urls
          stash_ids { stash_id endpoint }
          files { basename fingerprints { type value } }
          studio { id name }
          performers { id name }
          tags { id name }
          groups { group { id name } scene_index }
          paths { screenshot }
        }
      }
    `, { id: sceneId });
    return data.findScene;
  }

  function currentScenePhashes(current) {
    const file = (current.files || [])[0];
    if (!file) return [];
    return (file.fingerprints || []).filter(f => f.type === "phash").map(f => f.value);
  }

  function primaryPhash(current) {
    return currentScenePhashes(current)[0] || null;
  }

  // ── Create performer/studio in local Stash (name only) ─────────────────────

  async function createPerformerInStash(name, gender) {
    const input = { name };
    if (gender) input.gender = gender; // from the source (stash-boxes know it)
    const result = await gql(
      `mutation($input: PerformerCreateInput!) { performerCreate(input: $input) { id name } }`,
      { input }
    );
    if (!result.performerCreate) throw new Error("Create mutation returned no result");
    return result.performerCreate;
  }

  async function createStudioInStash(name) {
    const result = await gql(
      `mutation($input: StudioCreateInput!) { studioCreate(input: $input) { id name } }`,
      { input: { name } }
    );
    if (!result.studioCreate) throw new Error("Create mutation returned no result");
    return result.studioCreate;
  }

  // Look up a tag by exact name, creating it if it doesn't exist yet --
  // same find-or-create shape as marker-scenes' zzz-virtual lookup, but
  // this one creates on miss instead of erroring, since zzz-upload is a
  // plugin-owned marker tag rather than something the user is expected to
  // have pre-created.
  async function findOrCreateTagByName(name) {
    const data = await gql(
      `query F($name:String!){ findTags(tag_filter:{ name:{ value:$name, modifier: EQUALS } }, filter:{ per_page: 1 }){ tags{ id name } } }`,
      { name }
    );
    const found = (data.findTags.tags || [])[0];
    if (found) return found.id;
    const result = await gql(
      `mutation($input: TagCreateInput!){ tagCreate(input:$input){ id name } }`,
      { input: { name } }
    );
    if (!result.tagCreate) throw new Error("Create mutation returned no result");
    return result.tagCreate.id;
  }

  // ── Tags (flat picker -- see renderApply) ──────────────────────────────────

  async function fetchAllTags() {
    // Server already sorts by name (ASC); this client-side re-sort just
    // guarantees a case-insensitive ordering regardless of the server's
    // collation, and gives drawTagGrid's flat/filtered views a stable,
    // predictable order (previously sorted by scene_count desc, which made
    // chips jump around unpredictably between scenes -- alphabetical fixes
    // that).
    const data = await gql(`
      query SuperScrapeAllTags {
        findTags(filter: { per_page: -1, sort: "name", direction: ASC }) {
          tags { id name scene_count }
        }
      }
    `);
    return data.findTags.tags
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }

  // Batched by id (confirmed live: PerformerFilterType has no `id`
  // field to filter by, but findPerformers' top-level `performer_ids`
  // arg -- typed [Int!], not [ID!] -- does the job in one query instead
  // of one per matched performer).
  async function fetchPerformerTags(ids) {
    if (!ids.length) return [];
    const data = await gql(`
      query SuperScrapePerformerTags($ids: [Int!]) {
        findPerformers(performer_ids: $ids) {
          performers { id tags { id } }
        }
      }
    `, { ids });
    return data.findPerformers.performers;
  }

  // ── Apply scraped metadata directly via GraphQL ───────────────────────────

  async function applyToScene(sceneId, fieldChecks, selPerfNames, scraped, resolvedPerformers, resolvedStudio, current, contentUrl, coverPick, scrapedThumbnail, selectedTagIds, organized, addZzzUploadTag, stashDbIds, removedTagIds) {
    const input = { id: sceneId };
    if (fieldChecks.title && scraped.title) input.title = scraped.title;
    if (fieldChecks.date && scraped.date) input.date = scraped.date;
    if (fieldChecks.details && scraped.description) input.details = scraped.description;
    if (fieldChecks.studio && resolvedStudio?.found) input.studio_id = resolvedStudio.localId;
    if (fieldChecks.performers && selPerfNames.length) {
      const ids = resolvedPerformers.filter(p => selPerfNames.includes(p.name) && p.localId).map(p => p.localId);
      if (ids.length) input.performer_ids = ids;
    }
    if (fieldChecks.urls) {
      // Merge, never replace: keeps a virtual scene's ?t= link to its original.
      const existing = current.urls || [];
      const merged = [...new Set([...existing, contentUrl, ...(scraped.urls || [])].filter(Boolean))];
      if (merged.length !== existing.length) input.urls = merged;
    }
    if (coverPick === "scraped" && scrapedThumbnail) input.cover_image = scrapedThumbnail;
    // Tags: the scene's own tags start ticked in the picker; whatever is
    // ticked is added, and a scene tag you untick is removed (removedTagIds).
    // Independent of the per-field "Use" checkboxes above.
    const extraTagIds = selectedTagIds ? [...selectedTagIds] : [];
    const removed = new Set(removedTagIds || []);
    if (addZzzUploadTag) {
      try {
        extraTagIds.push(await findOrCreateTagByName("zzz-upload"));
      } catch (e) {
        throw new Error(`Failed to find/create "zzz-upload" tag: ${e.message}`);
      }
    }
    if (extraTagIds.length || removed.size) {
      const existingIds = (current.tags || []).map(t => t.id).filter(id => !removed.has(id));
      input.tag_ids = Array.from(new Set([...existingIds, ...extraTagIds]));
    }
    if (organized) input.organized = true;
    // StashDB-sourced matches (opts.viaStashDb) write their remote scene id
    // into stash_ids, merged with (not replacing) whatever endpoints the
    // scene already has, so find_duplicate_scenes' stash_id tier picks up
    // scenes scraped via SuperScrape, not just Data18StashDB.
    // One stash_id per stash-box picked; replaces any older id for the same box.
    const newIds = Array.isArray(stashDbIds) ? stashDbIds : (stashDbIds ? [stashDbIds] : []);
    if (newIds.length) {
      const existing = (current.stash_ids || [])
        .filter(s => !newIds.some(n => n.endpoint === s.endpoint))
        .map(s => ({ stash_id: s.stash_id, endpoint: s.endpoint }));
      input.stash_ids = [...existing, ...newIds.map(n => ({ stash_id: n.stash_id, endpoint: n.endpoint }))];
    }
    await gql(`mutation U($input:SceneUpdateInput!){sceneUpdate(input:$input){id}}`, { input });
  }

  // ── Modal shell + tabs ─────────────────────────────────────────────────────

  // ── Side panel (dock) ──────────────────────────────────────────────────
  // Docked, the scraper sits beside the page with no dimmed layer, so the
  // video stays playable. The choice is remembered per browser.
  const DOCK_KEY = "stashworkspace.dock"; // "left" | "right" | "" (pop-up)

  function readDock() {
    try { return localStorage.getItem(DOCK_KEY) ?? localStorage.getItem("superscrape.dock") ?? ""; } catch (_) { return ""; }
  }

  function setDock(side) {
    try { localStorage.setItem(DOCK_KEY, side); } catch (_) {}
    applyDock(side);
  }

  function applyDock(side) {
    document.body.classList.toggle("swp-docked-left", side === "left");
    document.body.classList.toggle("swp-docked-right", side === "right");
    const dockBtn = document.getElementById("swp-dock");
    const sideBtn = document.getElementById("swp-dock-side");
    if (dockBtn) dockBtn.textContent = side ? "Pop-up" : "Dock";
    if (sideBtn) {
      sideBtn.style.display = side ? "" : "none";
      sideBtn.textContent = side === "left" ? "Move right" : "Move left";
    }
    // Drop any dragged position so the stylesheet decides where the box goes.
    const box = document.getElementById("swp-box");
    if (box) box.style.left = box.style.top = box.style.transform = "";
    window.dispatchEvent(new Event("resize")); // let the video player re-measure
  }

  // The panel stays open while you browse, so name the scene it will write to.
  async function showTargetScene(sceneId) {
    try {
      const data = await gql(`query($id: ID!) { findScene(id: $id) { title files { basename } } }`, { id: sceneId });
      const name = data.findScene?.title || data.findScene?.files?.[0]?.basename || "";
      const el = document.getElementById("swp-target");
      if (el) el.textContent = el.title = `Scene ${sceneId}: ${name}`;
    } catch (_) { /* header just stays without a name */ }
  }

  // ── Workspace hooks (used by the TaggingWorkspace plugin) ───────────────
  // ws is null for a normal Scrape button session, so nothing below changes it.
  let ws = null;
  const LAST_KEY = "stashworkspace.last"; // studio/performers last applied in a workspace

  function readLast() {
    try { return JSON.parse(localStorage.getItem(LAST_KEY) || localStorage.getItem("superscrape.last")) || {}; } catch (_) { return {}; }
  }

  function saveLast(studio, performers) {
    const last = readLast();
    if (studio) last.studio = studio;
    if (performers.length) last.performers = performers;
    try { localStorage.setItem(LAST_KEY, JSON.stringify(last)); } catch (_) {}
  }

  // Visage has no public hook, so press its own menu item for the current frame.
  async function identifyFrame() {
    const toggle = document.querySelector("#operation-menu");
    toggle?.click();
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 100));
      const item = [...document.querySelectorAll(".dropdown-item")].find(e => e.textContent.trim() === "Visage: Identify frame");
      if (item) { item.click(); return; }
    }
    toggle?.click();
    setError("Could not find Visage's \"Identify frame\" menu item. Is the Visage plugin enabled?");
  }

  // No StashDB match and no store to scrape: tag by hand, duplicate check first.

  // The performer named in the filename ("Name - Title.mp4"), if already in Stash.
  async function findPerformerFromFilename(current) {
    const stem = ((current.files || [])[0]?.basename || "").replace(/\.[^.]+$/, "").replace(/^\d+_/, "");
    const cand = normalize(stem.split(/ - |_-_/)[0]);
    if (!cand || cand === normalize(stem)) return null;
    try {
      const d = await gql(`{ findPerformers(filter: { per_page: -1 }) { performers { id name alias_list } } }`);
      const all = d.findPerformers.performers;
      const hit = all.find(p => normalize(p.name) === cand) || all.find(p => (p.alias_list || []).some(x => normalize(x) === cand));
      return hit ? { name: hit.name, localId: hit.id, found: true } : null;
    } catch (_) { return null; }
  }

  // Extra tabs from source plugins: { id, label, render(sceneId, host) }.
  const extraTabs = [];      // settings sections from source plugins (e.g. Known Stores)
  let mainTabs = [];          // workflow tabs from StashWorkspace.js: { id, label, title? }
  let onTab = null;           // (tabId) => void
  let onSettings = null;      // () => void

  window.StashWorkspacePanel = {
    open(sceneId, hooks, initialRender) {
      closeModal();
      ws = hooks;
      if (!readDock()) setDock("right");
      openModal(sceneId, initialRender);
      const bar = document.createElement("div");
      bar.id = "swp-wsbar";
      document.getElementById("swp-box").appendChild(bar);
      bar.appendChild(document.getElementById("swp-footer")); // one toolbar
      return bar;
    },
    close() { ws = null; closeModal(); },
    isOpen: () => !!getModal(),
    // Source plugins' extra screens; StashWorkspace lists them in Settings.
    addTab(tab) { if (!extraTabs.some(t => t.id === tab.id)) extraTabs.push(tab); },
    extraTabs: () => extraTabs.slice(),
    // Workflow tabs along the top, and what the ⚙ button opens.
    setTabs(tabs, handler) { mainTabs = tabs; onTab = handler; },
    setSettings(handler) { onSettings = handler; },
    activeTab(id) {
      document.querySelectorAll("#swp-tabs .swp-tab").forEach(x => x.classList.toggle("swp-tab-active", x.dataset.tab === id));
    },
    host: { content: getContent, setStatus, setError, setFooter, steps: renderStepTracker, esc, gql, thumb: thumbWithHover, bindThumbs: bindThumbHovers, target: showTargetScene },
    // A record for tagging by hand: the scene's own performers/studio, plus
    // the performer named in the filename when Stash knows them.
    async manualRecord(sceneId) {
      const current = await fetchCurrentScene(sceneId);
      const guess = await findPerformerFromFilename(current);
      const performers = (current.performers || []).map(p => ({ name: p.name, localId: p.id, found: true }));
      if (guess && !performers.some(p => p.localId === guess.localId)) performers.push(guess);
      const studio = current.studio ? { name: current.studio.name, localId: current.studio.id, found: true } : null;
      return { source: "manual", sourceLabel: "Manual", scraped: {}, resolvedPerformers: performers, resolvedStudio: studio, resolvedTags: [], contentUrl: "", thumbnail: "" };
    },
    // Open Compare & Apply for a record (scraped, resolvedPerformers,
    // resolvedStudio, resolvedTags, source, sourceLabel, contentUrl,
    // thumbnail, remoteSiteId/endpoint for stash-box records).
    async applyRecord(sceneId, record, extra = {}) {
      setError(""); setStatus("Loading scene…");
      try {
        const current = await fetchCurrentScene(sceneId);
        let cfg = {};
        try { cfg = await readConfig(); } catch (_) { /* defaults below */ }
        setStatus("");
        const opts = {
          markOrganized: extra.markOrganized ?? !!cfg.markOrganizedDefault,
          addZzzUploadTag: extra.addZzzUploadTag ?? !!cfg.addZzzUploadTagDefault,
          skipZzzUploadForStashDb: false,
          viaStashDb: !!(record.remoteSiteId && record.endpoint),
          stashDbBox: record.endpoint ? { endpoint: record.endpoint } : null,
          onBack: extra.onBack,
          skipMale: !!extra.skipMale, // male performers start unticked
        };
        const storeInfo = { site: record.source === "manual" ? "manual" : (record.remoteSiteId ? "stashdb" : (record.sourceLabel || record.source)) };
        renderApply(sceneId, current, null, null, storeInfo, null, null, record, record.contentUrl || "", record.thumbnail || "", opts);
        renderStepTracker();
        // Fields to leave alone by default (e.g. a virtual scene's group-style title).
        for (const f of extra.skipFields || []) {
          const cb = document.querySelector(`.swp-field-chk[data-field="${f}"]`);
          if (cb) cb.checked = false;
        }
      } catch (e) {
        setStatus(""); setError(e.message);
      }
    },
    async remember(sceneId) {
      try {
        const d = await gql(`query($id: ID!) { findScene(id: $id) { studio { id name } performers { id name } } }`, { id: sceneId });
        const toRef = x => ({ localId: x.id, name: x.name });
        saveLast(d.findScene.studio ? toRef(d.findScene.studio) : null, d.findScene.performers.map(toRef));
      } catch (_) { /* paste just keeps the older value */ }
    },
    async confirmDelete(sceneId, onCancel) {
      const current = await fetchCurrentScene(sceneId);
      renderDeleteConfirm(sceneId, current, onCancel || (() => {}));
    },
  };

  function closeModal() {
    if (!getModal()) return;
    const hooks = ws;
    ws = null;
    hooks?.onClose();
    getModal().remove();
    document.body.classList.remove("swp-docked-left", "swp-docked-right");
    window.dispatchEvent(new Event("resize"));
  }

  function openModal(sceneId, initialRender) {
    if (getModal()) return;
    const overlay = document.createElement("div");
    overlay.id = MODAL_ID;
    overlay.innerHTML = `
      <div id="swp-box">
        <div id="swp-header">
          <div id="swp-heading">
            <span>Stash Workspace</span>
            <span id="swp-target"></span>
          </div>
          <button id="swp-dock-side" class="swp-btn swp-btn-secondary" type="button"></button>
          <button id="swp-dock" class="swp-btn swp-btn-secondary" type="button"></button>
          <button id="swp-settings" class="swp-btn swp-btn-secondary" type="button" title="Workspace settings">⚙</button>
          <button id="swp-close">✕</button>
        </div>
        <div id="swp-tabs">
          ${mainTabs.map(t => `<button class="swp-tab" data-tab="${esc(t.id)}" type="button" title="${esc(t.title || "")}">${esc(t.label)}</button>`).join("")}
        </div>
        <div id="swp-steps" class="swp-steps" style="display:none"></div>
        <div id="swp-error"  style="display:none"></div>
        <div id="swp-status" style="display:none"></div>
        <div id="swp-content"></div>
        <div id="swp-footer" class="swp-footer" style="display:none"></div>
      </div>
      <div id="swp-hover-preview"><img alt=""></div>`;
    document.body.appendChild(overlay);
    document.getElementById("swp-close").onclick = closeModal;
    document.getElementById("swp-settings").onclick = () => {
      window.StashWorkspacePanel.activeTab(null); setError(""); setStatus(""); setFooter(null); onSettings?.();
    };
    document.getElementById("swp-dock").onclick = () => setDock(readDock() ? "" : "right");
    document.getElementById("swp-dock-side").onclick = () => setDock(readDock() === "left" ? "right" : "left");
    applyDock(readDock());
    showTargetScene(sceneId);
    overlay.addEventListener("click", e => { if (e.target === overlay) closeModal(); });

    // Workspace tab redraws the workspace's first screen; extra tabs draw themselves.
    document.querySelectorAll("#swp-tabs .swp-tab").forEach(btn => btn.onclick = () => {
      window.StashWorkspacePanel.activeTab(btn.dataset.tab); setError(""); setStatus(""); setFooter(null);
      onTab?.(btn.dataset.tab);
    });

    // ── Drag to move ──────────────────────────────────────────────────────
    const box    = document.getElementById("swp-box");
    const header = document.getElementById("swp-header");
    let dragging = false, ox = 0, oy = 0;

    function onDragMove(e) {
      if (!dragging) return;
      let x = Math.max(0, Math.min(window.innerWidth  - box.offsetWidth,  e.clientX - ox));
      let y = Math.max(0, Math.min(window.innerHeight - box.offsetHeight, e.clientY - oy));
      box.style.left = x + "px";
      box.style.top  = y + "px";
    }

    function onDragEnd() {
      dragging = false;
      header.style.cursor = "grab";
      document.removeEventListener("mousemove", onDragMove);
      document.removeEventListener("mouseup",   onDragEnd);
    }

    header.addEventListener("mousedown", e => {
      if (e.button !== 0) return;
      if (e.target.closest("button") || readDock()) return;
      const rect = box.getBoundingClientRect();
      box.style.transform = "none";
      box.style.left = rect.left + "px";
      box.style.top  = rect.top  + "px";
      ox = e.clientX - rect.left;
      oy = e.clientY - rect.top;
      dragging = true;
      header.style.cursor = "grabbing";
      e.preventDefault();
      document.addEventListener("mousemove", onDragMove);
      document.addEventListener("mouseup",   onDragEnd);
    });
    // ── End drag ─────────────────────────────────────────────────────────────

    initialRender?.();
  }


  function setFooter(html) {
    const el = document.getElementById("swp-footer");
    if (!el) return;
    if (!html) { el.style.display = "none"; el.innerHTML = ""; return; }
    el.style.display = "flex";
    el.innerHTML = html;
  }


  // ── Duplicate-flow: confirm & delete the CURRENT scene ─────────────────
  // Mirrors Stash's own DeleteScenesDialog (ui/v2.5/src/components/Scenes/
  // DeleteScenesDialog.tsx): same two options (delete_file, delete_generated),
  // same danger-alert-with-path-list pattern shown once delete_file is
  // checked. Deliberately deviates from Stash's own default on ONE option:
  // delete_file defaults CHECKED here (Stash defaults it unchecked), because
  // by the time this screen appears we've already confirmed this scene is a
  // duplicate of one already in the library -- the whole point of the action
  // is removing the redundant file, not just the DB record.
  function renderDeleteConfirm(sceneId, current, onCancel) {
    const basename = (current.files || [])[0]?.basename || "";
    const thumb = current.paths?.screenshot;

    function bodyHtml(deleteFile) {
      return `
        <div class="swp-dupe-header">Delete this scene?</div>
        <div class="swp-dupe-card">
          ${thumbWithHover(thumb, "swp-result-thumb")}
          <div class="swp-result-info" style="flex:1">
            <div class="swp-result-title">${esc(current.title || basename || "(no title)")}</div>
            ${basename ? `<div class="swp-result-sub">${esc(basename)}</div>` : ""}
          </div>
        </div>
        <div class="swp-section-label">
          <label class="swp-item-label">
            <input type="checkbox" id="swp-del-file" ${deleteFile ? "checked" : ""} />
            <span>Delete file from disk</span>
          </label>
        </div>
        <div class="swp-section-label">
          <label class="swp-item-label">
            <input type="checkbox" id="swp-del-generated" checked />
            <span>Delete generated files (previews, sprites, markers)</span>
          </label>
        </div>
        ${deleteFile ? `
          <div class="swp-dupe-header swp-msg-err">
            ⚠ This will permanently delete this file from disk:
            <div class="swp-result-sub">${esc(basename || "(unknown path)")}</div>
          </div>` : ""}`;
    }

    function render(deleteFile) {
      getContent().innerHTML = bodyHtml(deleteFile);
      setFooter(`
        <button id="swp-del-cancel" class="swp-btn swp-btn-secondary">Cancel</button>
        <button id="swp-del-confirm" class="swp-btn swp-btn-danger">Delete</button>`);
      bindThumbHovers();

      document.getElementById("swp-del-file").onchange = (e) => render(e.target.checked);
      document.getElementById("swp-del-cancel").onclick = onCancel;

      document.getElementById("swp-del-confirm").onclick = async () => {
        const deleteFileNow = document.getElementById("swp-del-file").checked;
        const deleteGenerated = document.getElementById("swp-del-generated").checked;
        const btn = document.getElementById("swp-del-confirm");
        btn.disabled = true; btn.textContent = "Deleting…";
        setStatus(deleteFileNow ? "Deleting current scene and file from disk…" : "Deleting current scene…");
        try {
          await gql(`mutation($input: ScenesDestroyInput!) { scenesDestroy(input: $input) }`,
            { input: { ids: [sceneId], delete_file: deleteFileNow, delete_generated: deleteGenerated } });
          setStatus("");
          if (ws) { ws.onDeleted(sceneId); return; }
          renderStepTracker(null);
          getContent().innerHTML = `<div class="swp-success">✓ Current scene${deleteFileNow ? " and file" : ""} deleted${deleteFileNow ? " from disk" : ""}.</div>`;
          setFooter(`<button id="swp-dupe-close" class="swp-btn swp-btn-primary">Close</button>`);
          document.getElementById("swp-dupe-close").onclick = closeModal;
        } catch (e) {
          btn.disabled = false; btn.textContent = "Delete";
          setStatus("");
          setError(e.message);
        }
      };
    }

    render(/* deleteFile default */ true);
  }


  // ── Scrape flow: Step 4 — comparison table (unified: used regardless of
  // which site produced the scraped data) ───────────────────────────────────

  function matchBadge(found) {
    return found
      ? `<span class="swp-badge swp-badge-found">✓ in Stash</span>`
      : `<span class="swp-badge swp-badge-missing">✗ not found</span>`;
  }

  function renderApply(sceneId, current, parsed, match, storeInfo, storeKey, searchOutput, scrapeOutput, contentUrl, scrapedThumbnail, opts = {}) {
    setError("");
    renderStepTracker("apply", opts.stashDbStepShown);
    const scraped = scrapeOutput.scraped;
    const resolvedPerformers = scrapeOutput.resolvedPerformers || [];
    let resolvedStudio = scrapeOutput.resolvedStudio;
    const currentBasename = (current.files || [])[0]?.basename || "";

    const perfRowHtml = (resolvedPerformers.length || ws) ? `
      <div class="swp-compare-row">
        <div class="swp-compare-label" id="swp-perf-label">Performers</div>
        <div class="swp-compare-current">${esc((current.performers || []).map(p => p.name).join(", ") || "—")}</div>
        <div class="swp-compare-incoming" id="swp-perf-incoming">
          ${resolvedPerformers.map(p => `
            <div class="swp-perf-row">
              <label class="swp-item-label">
                <input type="checkbox" class="swp-perf-chk" data-name="${esc(p.name)}" ${p.found && !(opts.skipMale && p.gender === "MALE") ? "checked" : ""} />
                <span>${esc(p.name)}${p.gender === "MALE" ? ` <span class="swp-hint">(male)</span>` : ""} ${matchBadge(p.found)}</span>
              </label>
              ${!p.found ? `
                <button class="swp-btn swp-btn-secondary swp-btn-xs swp-perf-create" data-name="${esc(p.name)}" type="button">Create in Stash</button>
                <span class="swp-perf-inline-msg"></span>` : ""}
            </div>`).join("")}
        </div>
        <div class="swp-compare-toggle"><input type="checkbox" class="swp-field-chk" data-field="performers" checked /></div>
      </div>` : "";

    const studioIncomingHtml = resolvedStudio && resolvedStudio.name ? `
      <div class="swp-perf-row">
        <span>${esc(resolvedStudio.name)} ${matchBadge(resolvedStudio.found)}</span>
        ${!resolvedStudio.found ? `
          <button class="swp-btn swp-btn-secondary swp-btn-xs swp-studio-create" data-name="${esc(resolvedStudio.name)}" type="button">Create in Stash</button>
          <span class="swp-perf-inline-msg"></span>` : ""}
      </div>` : "—";

    // stash-box scene covers can't be GIFs -- scraped.thumbnailIsGif is
    // computed once server-side in extract() (Content-Type / magic-byte
    // check via the proxied session, see SuperScrape.py) so this never
    // needs a browser-side fetch. currentIsGif is a defensive extension
    // check only: Stash's own screenshot generator never actually emits a
    // GIF, but the fallback below still needs to degrade sanely if that
    // assumption is ever wrong.
    const currentImageUrl = current.paths?.screenshot || "";
    const currentIsGif = /\.gif(\?|$)/i.test(currentImageUrl);
    const incomingIsGif = !!scraped.thumbnailIsGif;
    const currentUsable = !!currentImageUrl && !currentIsGif;
    const incomingUsable = !!scrapedThumbnail && !incomingIsGif;
    const defaultCoverPick = (opts.viaStashDb && incomingUsable)
      ? "scraped"
      : currentUsable ? "current" : incomingUsable ? "scraped" : null;
    const noValidCover = (currentImageUrl || scrapedThumbnail) && !currentUsable && !incomingUsable;

    function coverBoxHtml(kind, url, usable, tag, selected) {
      if (!url) return `<div class="swp-cover-box swp-cover-empty"><span class="swp-hint">No image</span></div>`;
      return `
        <div class="swp-cover-box${selected ? " swp-cover-selected" : ""}${usable ? "" : " swp-cover-disabled"}" data-cover="${kind}">
          ${thumbWithHover(url, "swp-result-thumb")}
          <span class="swp-cover-tag${usable ? "" : " swp-cover-tag-warn"}">${tag}</span>
          <input type="radio" name="swp-cover-pick" value="${kind}" style="display:none" ${usable ? "" : "disabled"} ${selected ? "checked" : ""} />
        </div>`;
    }

    const currentTag = currentIsGif ? "⚠ GIF — unusable" : (defaultCoverPick === "current" ? "Current ✓" : "Current");
    const incomingTag = incomingIsGif ? "⚠ GIF — will be skipped" : (defaultCoverPick === "scraped" ? "Incoming ✓" : "Incoming");

    const imageRowHtml = (currentImageUrl || scrapedThumbnail || ws) ? `
      <div class="swp-compare-row">
        <div class="swp-compare-label" id="swp-cover-label">Cover Image</div>
        <div class="swp-compare-current">
          ${coverBoxHtml("current", currentImageUrl, currentUsable, currentTag, defaultCoverPick === "current")}
        </div>
        <div class="swp-compare-incoming" id="swp-cover-incoming">
          ${coverBoxHtml("scraped", scrapedThumbnail, incomingUsable, incomingTag, defaultCoverPick === "scraped")}
          ${noValidCover ? `<p class="swp-hint swp-warning" style="margin-top:.3rem">⚠ No valid cover available — GIFs can't be used as stash-box covers. Cover will be left unchanged.</p>` : ""}
        </div>
        <div class="swp-compare-toggle"></div>
      </div>` : "";

    const scalarFields = [
      ["title",   "Title",              current.title || currentBasename, scraped.title],
      ["date",    "Date",               current.date,                scraped.date],
      ["studio",  "Studio",             current.studio?.name,        studioIncomingHtml],
      ["urls",    "URLs (will merge)",  (current.urls || []).join(", "),
        [...new Set([contentUrl, ...(scraped.urls || [])].filter(Boolean))].filter(u => !(current.urls || []).includes(u)).join(", ")],
    ].filter(([, , , inc]) => inc);

    const scalarRowsHtml = scalarFields.map(([field, label, cur, inc]) => `
      <div class="swp-compare-row">
        <div class="swp-compare-label" id="swp-${field}-label">${esc(label)}</div>
        <div class="swp-compare-current">${esc(cur || "—")}</div>
        <div class="swp-compare-incoming"${field === "studio" ? ' id="swp-studio-incoming"' : ""}>${field === "studio" ? inc : esc(inc)}</div>
        <div class="swp-compare-toggle"><input type="checkbox" class="swp-field-chk" data-field="${field}" checked /></div>
      </div>`).join("");

    const currentDescriptionBlank = !current.details;
    const descriptionRowHtml = scraped.description ? `
      <div class="swp-compare-row swp-compare-row-tall${currentDescriptionBlank ? " swp-compare-row-full" : ""}">
        <div class="swp-compare-label">Description</div>
        ${currentDescriptionBlank ? "" : `<div class="swp-compare-current swp-trunc">${esc(current.details)}</div>`}
        <div class="swp-compare-incoming${currentDescriptionBlank ? " swp-compare-incoming-full" : ""}">
          <textarea id="swp-details-edit" class="swp-textarea">${esc(scraped.description)}</textarea>
        </div>
        <div class="swp-compare-toggle"><input type="checkbox" class="swp-field-chk" data-field="details" checked /></div>
      </div>` : "";

    getContent().innerHTML = `
      <div class="swp-compare-table${storeInfo.site === "manual" ? " swp-manual" : ""}">
        <div class="swp-compare-header">
          <div class="swp-compare-label"></div>
          <div class="swp-compare-current">Current</div>
          <div class="swp-compare-incoming">Incoming ${storeInfo.site === "stashdb" ? `<span class="swp-badge swp-badge-stashdb">StashDB</span>`
            : storeInfo.site === "manual" ? `<span class="swp-badge swp-badge-source">Manual</span>`
            : `(${esc(siteLabel(storeInfo.site))}) <span class="swp-badge swp-badge-source">Scraped</span>`}</div>
          <div class="swp-compare-toggle">Use</div>
        </div>
        ${imageRowHtml}
        ${scalarRowsHtml}
        ${perfRowHtml}
        ${descriptionRowHtml}
      </div>
      <div id="swp-tagpicker-wrap" class="swp-tags-block">
        <div id="swp-tags-head" class="swp-tags-head">
          <span class="swp-tags-title">Add tags</span>
          <span id="swp-tags-chev" class="swp-tags-chev">▼</span>
        </div>
        <div id="swp-tags-body" class="swp-tags-body">
          <div id="swp-ws-presets"></div>
          <div class="swp-row" style="margin-bottom:.4rem">
            <input id="swp-tag-filter" class="swp-input" type="text" placeholder="Filter tags…" />
            <button id="swp-tag-filter-clear" class="swp-btn swp-btn-secondary swp-btn-xs" type="button" style="display:none" title="Clear filter">✕</button>
          </div>
          <div id="swp-tag-grid"><span class="swp-hint">Loading tags…</span></div>
        </div>
      </div>
      <div id="swp-unmatched-wrap" class="swp-tags-block swp-unmatched-block" style="display:none"></div>
      ${ws ? `
        <div class="swp-row swp-ws-opts">
          <label class="swp-item-label"><input type="checkbox" id="swp-ws-zzz" ${opts.addZzzUploadTag && !(opts.skipZzzUploadForStashDb && opts.viaStashDb) ? "checked" : ""} /><span>Add zzz-upload tag</span></label>
          <label class="swp-item-label"><input type="checkbox" id="swp-ws-org" ${opts.markOrganized ? "checked" : ""} /><span>Mark Organized</span></label>
        </div>` : ""}`;

    setFooter(`
      <button id="swp-back2"   class="swp-btn swp-btn-secondary">← Back</button>
      <button id="swp-selall"  class="swp-btn swp-btn-secondary">All</button>
      <button id="swp-selnone" class="swp-btn swp-btn-secondary">None</button>
      ${opts.onDismiss ? `<button id="swp-dismiss2" class="swp-btn swp-btn-danger">Dismiss</button>` : ""}
      <button id="swp-apply"   class="swp-btn swp-btn-primary">Apply to Scene</button>`);

    bindThumbHovers();
    const tagsReady = renderTagPicker(resolvedPerformers, scrapeOutput.resolvedTags, (current.tags || []).map(t => t.id));
    const fieldChanges = {}; // custom field -> new value, or null to remove
    let syncPerformers = async () => {};
    if (ws) { addStudioPicker(); addWorkspaceIcons(); addPresets(); watchScenePerformers(); }
    if (ws && storeInfo.site === "manual") addPerformerPicker();

    function addPerformerRef(p) {
      if (resolvedPerformers.some(r => r.localId === p.localId)) return;
      resolvedPerformers.push({ ...p, found: true });
      document.getElementById("swp-perf-incoming").insertAdjacentHTML("afterbegin",
        `<div class="swp-perf-row"><label class="swp-item-label"><input type="checkbox" class="swp-perf-chk" data-name="${esc(p.name)}" checked /><span>${esc(p.name)} ${matchBadge(true)}</span></label></div>`);
      document.querySelector('.swp-field-chk[data-field="performers"]').checked = true;
      selectPerformerTags(p);
    }

    async function selectPerformerTags(p) {
      await tagsReady; // the picker resets the selection when it first draws
      const ids = await computePreselectedTagIds([{ ...p, found: true }], []);
      ids.forEach(id => {
        _selectedTagIds.add(id);
        document.querySelectorAll(`#swp-tag-grid .swp-tag-chip[data-id="${id}"]`).forEach(c => c.classList.add("swp-chip-on"));
      });
    }

    // Visage saves a confirmed performer straight to the scene and has no
    // event for it, so re-read the scene shortly after clicks, and before
    // Apply so she is never overwritten by the panel's list.
    function watchScenePerformers() {
      const cell = document.getElementById("swp-perf-incoming");
      const seen = new Set((current.performers || []).map(p => p.id));
      syncPerformers = async () => {
        try {
          const d = await gql(`query($id: ID!) { findScene(id: $id) { performers { id name } } }`, { id: sceneId });
          if (!cell.isConnected) return;
          d.findScene.performers.filter(p => !seen.has(p.id)).forEach(p => {
            seen.add(p.id);
            const known = resolvedPerformers.find(r => r.localId === p.id);
            if (!known) { addPerformerRef({ localId: p.id, name: p.name }); return; }
            cell.querySelectorAll(".swp-perf-chk").forEach(c => { if (c.dataset.name === known.name) c.checked = true; });
            selectPerformerTags(known);
          });
        } catch (_) { /* the next click tries again */ }
      };
      let pending;
      const onClick = () => {
        if (!cell.isConnected) { document.removeEventListener("click", onClick, true); return; }
        clearTimeout(pending);
        pending = setTimeout(syncPerformers, 1500);
      };
      document.addEventListener("click", onClick, true);
    }

    // Manual tagging: pick any local performer; each pick adds a ticked row.
    async function addPerformerPicker() {
      const cell = document.getElementById("swp-perf-incoming");
      const select = document.createElement("select");
      select.className = "swp-input";
      select.setAttribute("aria-label", "Add performer");
      select.add(new Option("", ""));
      cell.appendChild(select);
      select.onchange = () => {
        if (!select.value) return;
        addPerformerRef({ localId: select.value, name: select.selectedOptions[0].dataset.name });
        select.value = "";
      };
      try {
        const d = await gql(`{ findPerformers(filter: { per_page: -1, sort: "name" }) { performers { id name disambiguation } } }`);
        d.findPerformers.performers.forEach(pf => {
          const o = new Option(pf.disambiguation ? `${pf.name} (${pf.disambiguation})` : pf.name, pf.id);
          o.dataset.name = pf.name;
          select.add(o);
        });
      } catch (e) { setError(`Could not load performers: ${e.message}`); }
    }

    function setStudioRef(studio) {
      resolvedStudio = { ...studio, found: true };
      const picker = document.getElementById("swp-ws-studio");
      if (picker) picker.value = "";
      const cell = document.getElementById("swp-studio-incoming");
      cell.querySelector(".swp-perf-row")?.remove();
      cell.childNodes.forEach(n => { if (n.nodeType === 3) n.textContent = ""; });
      cell.insertAdjacentHTML("afterbegin", `<div class="swp-perf-row"><span>${esc(studio.name)} ${matchBadge(true)}</span></div>`);
      document.querySelector('.swp-field-chk[data-field="studio"]').checked = true;
    }

    // TagChips' groups and custom-field buttons. Unlike TagChips' own tab,
    // nothing is written until Apply.
    async function addPresets() {
      const host = document.getElementById("swp-ws-presets");
      try {
        const [cfgData, sceneData] = await Promise.all([
          gql(`{ configuration { plugins } }`),
          gql(`query($id: ID!) { findScene(id: $id) { custom_fields } }`, { id: sceneId }),
        ]);
        const chips = cfgData.configuration.plugins?.TagChips || {};
        const values = { ...(sceneData.findScene.custom_fields || {}) };
        const section = (title, items, render) => {
          if (!items.length) return;
          host.insertAdjacentHTML("beforeend", `<p class="swp-cat-heading">${title}</p><hr class="swp-cat-divider" />`);
          const grid = document.createElement("div");
          grid.className = "swp-tag-grid";
          items.forEach(item => {
            const chip = document.createElement("span");
            chip.className = "swp-tag-chip";
            chip.textContent = chip.title = item.label;
            render(chip, item);
            grid.appendChild(chip);
          });
          host.appendChild(grid);
        };
        section("Groups", chips.groups || [], (chip, g) => {
          chip.onclick = () => {
            (g.memberTagIds || []).forEach(id => {
              _selectedTagIds.add(id);
              document.querySelectorAll(`#swp-tag-grid .swp-tag-chip[data-id="${id}"]`).forEach(c => c.classList.add("swp-chip-on"));
            });
            if (g.performerId) addPerformerRef({ localId: g.performerId, name: g.performerLabel || `Performer ${g.performerId}` });
            if (g.studioId) setStudioRef({ localId: g.studioId, name: g.studioLabel || `Studio ${g.studioId}` });
            chip.classList.add("swp-chip-on");
          };
        });
        const buttons = (chips.fieldButtons || []).filter(b => (b.entities || ["scene"]).includes("scene"));
        section("Fields", buttons, (chip, b) => {
          chip.dataset.key = b.key;
          chip.dataset.value = b.value;
          chip.classList.toggle("swp-chip-on", String(values[b.key]) === b.value);
          chip.onclick = () => {
            const on = String(values[b.key]) !== b.value;
            if (on) values[b.key] = b.value; else delete values[b.key];
            fieldChanges[b.key] = on ? b.value : null;
            host.querySelectorAll("[data-key]").forEach(c => c.classList.toggle("swp-chip-on", String(values[c.dataset.key]) === c.dataset.value));
          };
        });
      } catch (e) { setError(`Could not load TagChips groups and fields: ${e.message}`); }
    }

    // Every local studio, blank by default (blank keeps the scraped/current one).
    async function addStudioPicker() {
      const cell = document.getElementById("swp-studio-incoming");
      if (!cell) return;
      const select = document.createElement("select");
      select.id = "swp-ws-studio";
      select.className = "swp-input";
      select.setAttribute("aria-label", "Choose studio");
      select.add(new Option("", ""));
      cell.appendChild(select);
      const scrapedStudio = resolvedStudio;
      select.onchange = () => {
        const o = select.selectedOptions[0];
        resolvedStudio = select.value ? { localId: select.value, name: o.text, found: true } : scrapedStudio;
        if (select.value) document.querySelector('.swp-field-chk[data-field="studio"]').checked = true;
      };
      try {
        const d = await gql(`{ findStudios(filter: { per_page: -1, sort: "name" }) { studios { id name } } }`);
        d.findStudios.studios.forEach(st => select.add(new Option(st.name, st.id)));
      } catch (e) { setError(`Could not load studios: ${e.message}`); }
    }

    // Paste-last and identify icons, at the right of the studio/performer rows.
    function addWorkspaceIcons() {
      const last = readLast();
      const icon = (cellId, label, glyph, onClick) => {
        const cell = document.getElementById(cellId);
        if (!cell) return;
        const b = document.createElement("button");
        b.type = "button";
        b.className = "swp-btn swp-btn-secondary swp-ws-icon";
        b.title = label;
        b.setAttribute("aria-label", label);
        b.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">${glyph}</svg>`;
        b.onclick = onClick;
        let row = cell.querySelector(".swp-ws-icons");
        if (!row) {
          row = document.createElement("div");
          row.className = "swp-ws-icons";
          cell.appendChild(row);
        }
        row.appendChild(b);
      };
      const clipboard = '<rect x="5" y="5" width="14" height="16" rx="2"/><rect x="9" y="3" width="6" height="4" rx="1"/>';
      // The player's current frame as the incoming cover (e.g. a virtual
      // scene: the original is playing on this page).
      icon("swp-cover-label", "Use the player's current frame as the cover",
        '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7l2-3h4l2 3"/><circle cx="12" cy="13.5" r="3.5"/>', useFrameAsCover);
      icon("swp-studio-label", last.studio ? `Paste last studio: ${last.studio.name}` : "No studio applied yet", clipboard, () => {
        if (last.studio) setStudioRef(last.studio);
      });
      icon("swp-perf-label", "Identify performer from the current video frame (Visage)",
        '<circle cx="10" cy="10" r="6"/><path d="M15 15l6 6"/>', identifyFrame);
      const names = (last.performers || []).map(p => p.name).join(", ");
      icon("swp-perf-label", names ? `Paste last performer: ${names}` : "No performer applied yet", clipboard, () => {
        (last.performers || []).forEach(addPerformerRef);
      });
    }

    function useFrameAsCover() {
      const v = document.querySelector("video-js video.vjs-tech") || document.querySelector("video.vjs-tech");
      if (!v || !v.videoWidth) { setError("Play the video first, then pause on the frame you want."); return; }
      try {
        const c = document.createElement("canvas");
        c.width = v.videoWidth; c.height = v.videoHeight;
        c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
        scrapedThumbnail = c.toDataURL("image/jpeg", 0.92);
      } catch (e) { setError(`Couldn't grab the frame: ${e.message}`); return; }
      setError("");
      const cell = document.getElementById("swp-cover-incoming");
      cell.innerHTML = coverBoxHtml("scraped", scrapedThumbnail, true, `Frame ${fmtTime(v.currentTime)} ✓`, true);
      bindThumbHovers();
      document.querySelectorAll('input[name="swp-cover-pick"]').forEach(r => { r.checked = r.value === "scraped"; });
      document.querySelectorAll(".swp-cover-box[data-cover]").forEach(b => b.classList.toggle("swp-cover-selected", b.dataset.cover === "scraped"));
      wireCoverBoxes();
    }

    function fmtTime(sec) {
      sec = Math.floor(sec || 0);
      return `${Math.floor(sec / 3600)}:${String(Math.floor(sec / 60) % 60).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
    }

    // Whole-thumbnail click-to-select for the cover boxes -- the actual
    // selection state still lives on the hidden swp-cover-pick radios (so
    // swp-apply's existing querySelector('input[name="swp-cover-pick"]:checked')
    // read doesn't need to change), this just gives each box a bigger,
    // more obvious click target than the radio input alone. Disabled
    // boxes (GIF-flagged incoming cover) are never wired up -- clicking
    // them does nothing, matching their disabled radio underneath.
    function wireCoverBoxes() {
      document.querySelectorAll(".swp-cover-box[data-cover]:not(.swp-cover-disabled)").forEach(box => {
        if (box.dataset.wired) return;
        box.dataset.wired = "1";
        box.addEventListener("click", () => {
          const kind = box.dataset.cover;
          document.querySelectorAll('input[name="swp-cover-pick"]').forEach(r => { r.checked = (r.value === kind); });
          document.querySelectorAll(".swp-cover-box[data-cover]").forEach(b => b.classList.toggle("swp-cover-selected", b.dataset.cover === kind));
        });
      });
    }
    wireCoverBoxes();

    document.getElementById("swp-back2").onclick = opts.onBack || (() => {});
    if (opts.onDismiss) document.getElementById("swp-dismiss2").onclick = opts.onDismiss;
    document.getElementById("swp-selall").onclick  = () =>
      document.querySelectorAll(".swp-field-chk,.swp-perf-chk").forEach(c => { c.checked = true; });
    document.getElementById("swp-selnone").onclick = () =>
      document.querySelectorAll(".swp-field-chk,.swp-perf-chk").forEach(c => { c.checked = false; });

    document.getElementById("swp-apply").onclick = async () => {
      await syncPerformers();
      const fieldChecks = {};
      document.querySelectorAll(".swp-field-chk").forEach(cb => { fieldChecks[cb.dataset.field] = cb.checked; });
      const selPerfs = [...document.querySelectorAll(".swp-perf-chk:checked")].map(cb => cb.dataset.name);
      const coverPick = document.querySelector('input[name="swp-cover-pick"]:checked')?.value || "current";
      const detailsTextarea = document.getElementById("swp-details-edit");
      const scrapedForApply = detailsTextarea ? { ...scraped, description: detailsTextarea.value } : scraped;
      const selectedTagIds = getSelectedTagIds();

      if (!ws && !Object.values(fieldChecks).some(Boolean) && !selPerfs.length && !selectedTagIds.length) {
        setError("Select at least one field"); return;
      }

      setError("");
      const btn = document.getElementById("swp-apply");
      btn.disabled = true; btn.textContent = "Applying…";
      setStatus("Writing to scene…");

      try {
        const stashDbIds = scrapeOutput?.stashIds?.length ? scrapeOutput.stashIds
          : (opts.viaStashDb && scrapeOutput?.remoteSiteId && opts.stashDbBox?.endpoint)
          ? { stash_id: scrapeOutput.remoteSiteId, endpoint: opts.stashDbBox.endpoint }
          : null;
        const effectiveZzzUpload = ws ? document.getElementById("swp-ws-zzz").checked
          : opts.addZzzUploadTag && !(opts.skipZzzUploadForStashDb && opts.viaStashDb);
        const organized = ws ? document.getElementById("swp-ws-org").checked : opts.markOrganized;
        const removedTagIds = [..._existingTagIds].filter(id => !_selectedTagIds.has(id));
        await applyToScene(sceneId, fieldChecks, selPerfs, scrapedForApply, resolvedPerformers, resolvedStudio, current, contentUrl, coverPick, scrapedThumbnail, selectedTagIds, organized, effectiveZzzUpload, stashDbIds, removedTagIds);
        const changed = Object.entries(fieldChanges);
        if (changed.length) {
          await gql(`mutation U($input: SceneUpdateInput!) { sceneUpdate(input: $input) { id } }`, { input: { id: sceneId, custom_fields: {
            partial: Object.fromEntries(changed.filter(([, v]) => v !== null)),
            remove: changed.filter(([, v]) => v === null).map(([k]) => k),
          } } });
        }
        await bumpLastUsed(storeKey, storeInfo);
        setStatus("");
        if (ws) {
          saveLast(
            fieldChecks.studio && resolvedStudio?.found ? { localId: resolvedStudio.localId, name: resolvedStudio.name } : null,
            fieldChecks.performers ? resolvedPerformers.filter(p => p.localId && selPerfs.includes(p.name)).map(p => ({ localId: p.localId, name: p.name })) : []);
          ws.onApplied();
        } else if (opts.onApplied) opts.onApplied(); else renderDone();
      } catch (e) {
        setError(e.message);
        btn.disabled = false; btn.textContent = "Apply to Scene"; setStatus("");
      }
    };

    document.querySelectorAll(".swp-perf-create").forEach(btn => {
      btn.addEventListener("click", async () => {
        const name = btn.dataset.name;
        const row = btn.closest(".swp-perf-row");
        const msgEl = row?.querySelector(".swp-perf-inline-msg");
        btn.disabled = true; btn.textContent = "Creating…";
        try {
          const entry = resolvedPerformers.find(p => p.name === name);
          const created = await createPerformerInStash(name, entry?.gender);
          if (entry) { entry.localId = created.id; entry.found = true; }
          const chk = row?.querySelector(".swp-perf-chk");
          const badge = row?.querySelector(".swp-badge");
          if (chk) chk.checked = !(opts.skipMale && entry?.gender === "MALE");
          if (badge) badge.outerHTML = matchBadge(true);
          btn.style.display = "none";
          if (msgEl) { msgEl.className = "swp-perf-inline-msg swp-msg-ok"; msgEl.textContent = "✓ Created"; }
        } catch (e) {
          btn.disabled = false; btn.textContent = "Create in Stash";
          if (msgEl) { msgEl.className = "swp-perf-inline-msg swp-msg-err"; msgEl.textContent = `✗ ${e.message}`; }
        }
      });
    });

    document.querySelectorAll(".swp-studio-create").forEach(btn => {
      btn.addEventListener("click", async () => {
        const name = btn.dataset.name;
        const row = btn.closest(".swp-perf-row");
        const msgEl = row?.querySelector(".swp-perf-inline-msg");
        btn.disabled = true; btn.textContent = "Creating…";
        try {
          const created = await createStudioInStash(name);
          if (resolvedStudio) { resolvedStudio.localId = created.id; resolvedStudio.found = true; }
          const badge = row?.querySelector(".swp-badge");
          if (badge) badge.outerHTML = matchBadge(true);
          btn.style.display = "none";
          if (msgEl) { msgEl.className = "swp-perf-inline-msg swp-msg-ok"; msgEl.textContent = "✓ Created"; }
        } catch (e) {
          btn.disabled = false; btn.textContent = "Create in Stash";
          if (msgEl) { msgEl.className = "swp-perf-inline-msg swp-msg-err"; msgEl.textContent = `✗ ${e.message}`; }
        }
      });
    });
  }

  // ── Tag-chip picker — BELOW the back/select-all/select-none/apply row
  // (deliberately, per explicit reasoning: the action buttons stay
  // reachable without scrolling past a long tag list every time). Flat
  // list (no categories, unlike TagChips), sorted by scene_count desc,
  // fixed-size CSS grid (same visual language as TagChips' .tc-tag-grid,
  // different namespace -- no cross-import). Selected tags are ADDED to
  // whatever the scrape/apply flow already sets (merge, not replace). ──────

  let _allTagsCache = null;
  // TagChips' own categories (id/label/tagIds), read straight out of
  // configuration.plugins.TagChips -- confirmed live that
  // `{ configuration { plugins } }` returns EVERY plugin's config in one
  // response (not scoped to the calling plugin), the same query shape
  // SuperScrape's own readConfig() already uses for its own key. null
  // means "not fetched yet" (distinct from [] = fetched, TagChips not
  // installed or has zero categories configured), checked once and
  // cached like _allTagsCache.
  let _tagChipsCategoriesCache = null;

  async function fetchTagChipsCategories() {
    try {
      const data = await gql(`{ configuration { plugins } }`);
      const cfg = (data.configuration.plugins || {})["TagChips"] || {};
      return Array.isArray(cfg.categories) ? cfg.categories : [];
    } catch (e) {
      return [];
    }
  }

  // Mirrors TagChips' own buildCategorizedSections (TagChips.js) for
  // category structure only: categories in TagChips' stored array order,
  // anything not in any category falls into an "Uncategorized" section
  // appended last. Tags within each section are sorted alphabetically
  // (case-insensitive) rather than by scene_count like TagChips does --
  // SuperScrape intentionally diverges here (usage-based order made chips
  // jump around unpredictably between scenes). Duplicated rather than
  // imported -- Stash loads each plugin's JS as an independent bundle
  // with no cross-plugin import mechanism, same reasoning as this file's
  // existing "visual language only, no cross-import" tag-grid CSS.
  function buildCategorizedSections(tags, categories) {
    const tagById = new Map(tags.map(t => [t.id, t]));
    const usedIds = new Set();
    const sections = categories.map(cat => {
      const catTags = (cat.tagIds || []).map(id => tagById.get(id)).filter(Boolean);
      catTags.forEach(t => usedIds.add(t.id));
      catTags.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
      return { id: cat.id, label: cat.label, tags: catTags };
    });
    const uncategorized = tags.filter(t => !usedIds.has(t.id));
    uncategorized.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    sections.push({ id: "__uncategorized", label: "Uncategorized", tags: uncategorized });
    return sections;
  }

  // Selection lives here, independent of the DOM -- filtering the grid
  // removes non-matching chips from the DOM entirely (confirmed live: a
  // chip toggled on, then filtered out of view, then the filter cleared,
  // came back NOT selected, because nothing but its own DOM class tracked
  // selection). getSelectedTagIds() below is the only source of truth
  // read at apply-time, not a DOM query.
  let _selectedTagIds = new Set();
  let _existingTagIds = new Set(); // tags the scene has now

  function getSelectedTagIds() {
    return [..._selectedTagIds];
  }

  // Pre-select the UNION of tags already on any MATCHED (found: true)
  // performer -- i.e. an existing local Stash performer resolved via
  // resolve_performer's exact/alias/fuzzy tiers, NOT one newly created via
  // "Create in Stash" during this same scrape (no localId to look up tags
  // against yet). Extracted out of renderTagPicker so the batch queue-
  // builder can run the exact same pre-selection at queue time (per its
  // own "tags carry through" requirement) without duplicating this logic.
  async function computePreselectedTagIds(resolvedPerformers, resolvedTags) {
    const ids = new Set();
    const matchedIds = [...new Set((resolvedPerformers || [])
      .filter(p => p.found && p.localId)
      .map(p => Number(p.localId)))];
    if (matchedIds.length) {
      try {
        const performers = await fetchPerformerTags(matchedIds);
        for (const p of performers) {
          for (const t of (p.tags || [])) ids.add(t.id);
        }
      } catch (e) {
        // Non-fatal -- pre-selection is a convenience, not required for
        // the picker to function; falls through with nothing pre-checked.
      }
    }
    // Additive: matched scraped keywords (resolve_tags found:true entries)
    // join whatever performer-tag pre-selection already produced above --
    // never a replacement for it.
    for (const t of (resolvedTags || [])) {
      if (t.found && t.localId) ids.add(t.localId);
    }
    return ids;
  }

  async function renderTagPicker(resolvedPerformers, resolvedTags, currentTagIds = []) {
    // The scene's own tags start ticked (outlined as "on the scene") so a
    // second visit shows what's there; unticking one removes it on Apply.
    _existingTagIds = new Set(currentTagIds);
    const grid = document.getElementById("swp-tag-grid");
    if (!grid) return;
    try {
      if (!_allTagsCache) _allTagsCache = await fetchAllTags();
    } catch (e) {
      grid.innerHTML = `<span class="swp-hint">Could not load tags: ${esc(e.message)}</span>`;
      return;
    }
    if (_tagChipsCategoriesCache === null) {
      _tagChipsCategoriesCache = await fetchTagChipsCategories();
    }

    // One-time pre-population at render time only -- does not re-run if
    // performer checkboxes change later elsewhere in the comparison table
    // (re-syncing on every toggle would clobber manual chip edits). Chips
    // pre-selected this way are exactly as toggleable as any manually-
    // clicked chip (the scene's own tags are added on top, see above),
    // nothing locked.
    _selectedTagIds = await computePreselectedTagIds(resolvedPerformers, resolvedTags);
    _existingTagIds.forEach(id => _selectedTagIds.add(id));

    drawTagGrid(_allTagsCache);
    renderUnmatchedKeywords(resolvedTags);

    const filterInput = document.getElementById("swp-tag-filter");
    const filterClearBtn = document.getElementById("swp-tag-filter-clear");
    if (filterInput) {
      filterInput.addEventListener("input", () => {
        const q = normalize(filterInput.value);
        const filtered = q ? _allTagsCache.filter(t => normalize(t.name).includes(q)) : _allTagsCache;
        // While a filter is active, show matches as one flat list regardless
        // of category -- a match could span several categories, and forcing
        // the grouped/collapsible layout on a short filtered result would
        // just add visual noise for no benefit. Clearing the filter (empty
        // query) reverts to the normal grouped view.
        drawTagGrid(filtered, /* flat */ !!q);
        if (filterClearBtn) filterClearBtn.style.display = filterInput.value ? "" : "none";
      });
    }
    if (filterClearBtn) {
      filterClearBtn.addEventListener("click", () => {
        filterInput.value = "";
        drawTagGrid(_allTagsCache);
        filterClearBtn.style.display = "none";
        filterInput.focus();
      });
    }

    const tagsHead = document.getElementById("swp-tags-head");
    if (tagsHead) {
      tagsHead.addEventListener("click", () => {
        const body = document.getElementById("swp-tags-body");
        const chev = document.getElementById("swp-tags-chev");
        if (!body) return;
        const collapsed = body.style.display === "none";
        body.style.display = collapsed ? "" : "none";
        if (chev) chev.textContent = collapsed ? "▼" : "▶";
      });
    }
  }

  function drawTagGrid(tags, flat = false) {
    const grid = document.getElementById("swp-tag-grid");
    if (!grid) return;
    if (!tags.length) { grid.innerHTML = `<span class="swp-hint">No tags match.</span>`; return; }

    const chipHtml = t =>
      `<span class="swp-tag-chip${_selectedTagIds.has(t.id) ? " swp-chip-on" : ""}${_existingTagIds.has(t.id) ? " swp-chip-existing" : ""}" data-id="${esc(t.id)}" title="${esc(t.name)}${_existingTagIds.has(t.id) ? " (on the scene now; untick to remove)" : ""}">${esc(t.name)}</span>`;

    const categories = _tagChipsCategoriesCache || [];
    if (flat || !categories.length) {
      // Flat fallback also covers "TagChips isn't installed / has no
      // categories configured" -- same rendering path as an active filter.
      grid.innerHTML = `<div class="swp-tag-grid">${tags.map(chipHtml).join("")}</div>`;
    } else {
      const sections = buildCategorizedSections(tags, categories);
      grid.innerHTML = sections
        .filter(s => s.tags.length)
        .map(s => `
          <p class="swp-cat-heading">${esc(s.label)}</p>
          <hr class="swp-cat-divider" />
          <div class="swp-tag-grid">${s.tags.map(chipHtml).join("")}</div>
        `).join("");
    }

    grid.querySelectorAll(".swp-tag-chip").forEach(chip => {
      chip.addEventListener("click", () => {
        const id = chip.dataset.id;
        const on = !_selectedTagIds.has(id);
        if (on) _selectedTagIds.add(id); else _selectedTagIds.delete(id);
        // The same tag can sit in several TagChips categories, so keep
        // every chip for this id in sync, not just the one clicked.
        grid.querySelectorAll(".swp-tag-chip").forEach(c => {
          if (c.dataset.id === id) c.classList.toggle("swp-chip-on", on);
        });
      });
    });
  }

  // ── Unmatched-keyword section — collapsible, BELOW the tag-chip picker,
  // collapsed by default (unlike the "Add tags" picker above): these are
  // scraped keywords with no local Stash tag match at all, so an expanded
  // default would just be noise on the common case where everything
  // already matched. Uses <details>/<summary> -- same proven collapsible
  // pattern as Data18StashDB's own unmatched-tags section (.d18-unmatched-
  // toggle), not a hand-rolled click-toggle -- native disclosure state,
  // no JS needed for expand/collapse. Each keyword gets its own Create
  // button (not a bulk button), same inline find-or-create pattern as
  // swp-perf-create/swp-studio-create above: clicking Create makes the tag
  // in Stash, adds it to the chip grid pre-checked, and removes the
  // keyword's own unmatched row, all without a full re-render.
  function renderUnmatchedKeywords(resolvedTags) {
    const wrap = document.getElementById("swp-unmatched-wrap");
    if (!wrap) return;
    const unmatched = (resolvedTags || []).filter(t => !t.found);
    if (!unmatched.length) { wrap.style.display = "none"; wrap.innerHTML = ""; return; }
    wrap.style.display = "";

    const rowsHtml = unmatched.map(t => `
      <div class="swp-perf-row">
        <span>${esc(t.name)}</span>
        <button class="swp-btn swp-btn-secondary swp-btn-xs swp-keyword-create" data-name="${esc(t.name)}" type="button">Create</button>
        <span class="swp-perf-inline-msg"></span>
      </div>`).join("");

    wrap.innerHTML = `
      <details id="swp-unmatched-details">
        <summary id="swp-unmatched-summary" class="swp-unmatched-toggle">Unmatched keywords (${unmatched.length})</summary>
        <div id="swp-unmatched-body" class="swp-tags-body">${rowsHtml}</div>
      </details>`;

    wrap.querySelectorAll(".swp-keyword-create").forEach(btn => {
      btn.addEventListener("click", async () => {
        const name = btn.dataset.name;
        const row = btn.closest(".swp-perf-row");
        const msgEl = row?.querySelector(".swp-perf-inline-msg");
        btn.disabled = true; btn.textContent = "Creating…";
        try {
          const id = await findOrCreateTagByName(name);
          if (!_allTagsCache.some(t => t.id === id)) {
            _allTagsCache.push({ id, name, scene_count: 0 });
          }
          _selectedTagIds.add(id);
          drawTagGrid(_allTagsCache);
          row.remove();
          const remaining = wrap.querySelectorAll(".swp-perf-row").length;
          if (!remaining) {
            wrap.style.display = "none"; wrap.innerHTML = "";
          } else {
            const summaryEl = document.getElementById("swp-unmatched-summary");
            if (summaryEl) summaryEl.textContent = `Unmatched keywords (${remaining})`;
          }
        } catch (e) {
          btn.disabled = false; btn.textContent = "Create";
          if (msgEl) { msgEl.className = "swp-perf-inline-msg swp-msg-err"; msgEl.textContent = `✗ ${e.message}`; }
        }
      });
    });
  }

  // ── Scrape flow: Step 5 — done ────────────────────────────────────────────

  function renderDone() {
    setError(""); setStatus("");
    renderStepTracker(null);
    setFooter(null);
    getContent().innerHTML = `<div class="swp-success">✓ Scene updated! Reloading…</div>`;
    setTimeout(() => window.location.reload(), 1500);
  }


})();

// WorkspaceStores.js -- adds a "Known Stores" tab to the StashWorkspace panel
// (moved from SuperScrape's Manage Known Stores tab).
(function () {
  "use strict";
  const PLUGIN_ID = "WorkspaceStores";
  const SITE_DOMAINS = { "iwantclips.com": "iwantclips", "manyvids.com": "manyvids", "clips4sale.com": "clips4sale", "goddesssnow.com": "goddesssnow" };
  const LABELS = { iwantclips: "iWantClips", manyvids: "ManyVids", clips4sale: "Clips4Sale", goddesssnow: "Goddess Snow" };
  const normalize = s => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const siteLabel = s => LABELS[s] || s || "?";

  function detectSiteFromUrl(url) {
    try {
      const host = new URL(url).hostname.toLowerCase();
      for (const [d, site] of Object.entries(SITE_DOMAINS)) if (host === d || host.endsWith("." + d)) return site;
    } catch (_) { /* not a URL */ }
    return null;
  }
  function extractStoreIdFromUrl(url, site) {
    const m = site === "iwantclips" ? url.match(/\/store\/\d+\/([^/?#]+)/)
      : site === "manyvids" ? url.match(/\/Profile\/(\d+)/i)
      : site === "clips4sale" ? url.match(/\/studio\/(\d+)/i) : null;
    return site === "goddesssnow" ? "vod" : (m ? m[1] : null);
  }
  const storeIdFieldName = site => ({ iwantclips: "modelUsername", manyvids: "profileId", clips4sale: "studioId" })[site] || "storeId";

  let host = null;
  let sceneId = null;
  const gql = (q, v) => host.gql(q, v);

  // Runs one of this plugin's tasks; the result comes back on its tag.
  async function runTask(task, args) {
    const tagName = `__wsrc_${PLUGIN_ID}__`;
    const a = Object.entries(args).map(([key, v]) => ({ key, value: { str: String(v) } }));
    const job = (await gql(`mutation R($n: String!, $a: [PluginArgInput!]) { runPluginTask(plugin_id: "${PLUGIN_ID}", task_name: $n, args: $a) }`, { n: task, a })).runPluginTask;
    for (let i = 0; i < 180; i++) {
      await new Promise(r => setTimeout(r, 700));
      const j = (await gql(`query($i: FindJobInput!) { findJob(input: $i) { status description } }`, { i: { id: job } })).findJob;
      if (!j || j.status === "FINISHED") break;
      if (j.status === "FAILED") throw new Error(j.description || `${task} failed`);
    }
    const t = ((await gql(`query($q: String) { findTags(filter: { q: $q, per_page: 5 }) { tags { id name description } } }`, { q: tagName })).findTags.tags || []).find(x => x.name === tagName);
    if (!t?.description) throw new Error(`${task} returned nothing. Check Settings → Logs.`);
    gql(`mutation D($id: ID!) { tagDestroy(input: { id: $id }) }`, { id: t.id }).catch(() => {});
    const r = JSON.parse(t.description);
    if (r.ok === false) throw new Error(r.error || `${task} failed`);
    return r.output;
  }

  async function readConfig() {
    const d = await gql(`{ configuration { plugins } }`);
    const all = d.configuration.plugins || {};
    const own = all[PLUGIN_ID] || {};
    // Until migrated, show SuperScrape's known stores.
    return own.performerStoreMap ? own : { ...(all.SuperScrape || {}), ...own };
  }
  async function writeConfig(patch) {
    const d = await gql(`{ configuration { plugins } }`);
    const stored = (d.configuration.plugins || {})[PLUGIN_ID] || {};
    const base = stored.performerStoreMap ? stored : await readConfig();
    await gql(`mutation C($id: ID!, $input: Map!) { configurePlugin(plugin_id: $id, input: $input) }`, { id: PLUGIN_ID, input: { ...base, ...patch } });
  }

  function renderStoreList() {
    const esc = host.esc;
    host.setError(""); host.setFooter(null);
    host.content().innerHTML = `<p class="swp-hint">Loading known stores…</p>`;
    readConfig().then(cfg => {
      const map = cfg.performerStoreMap || {};
      const entries = Object.entries(map).sort((a, b) => (a[1].displayName || a[0]).localeCompare(b[1].displayName || b[0]));
      host.content().innerHTML = `
        <div class="swp-row">
          <span class="swp-section-label" style="margin:0">Known Stores (${entries.length})</span>
          <button id="wst-new" class="swp-store-manage-btn">+ add store</button>
        </div>
        <p class="swp-hint">The store sites source looks up a scene's performer here first.</p>
        <div class="wst-find">
          <span class="swp-section-label" style="margin:0">Find a store</span>
          <div class="swp-row"><input id="wst-find-name" class="swp-input" placeholder="Performer name" />
            <button id="wst-find-go" class="swp-btn swp-btn-primary">Search</button></div>
          <div id="wst-find-results"></div>
        </div>
        ${entries.length === 0 ? `<div class="swp-hint">No stores confirmed yet.</div>` : `
          <div class="swp-store-list">
            ${entries.map(([key, e]) => `
              <div class="swp-store-row">
                <span class="swp-store-site-badge">${siteLabel(e.site)}</span>
                <span class="swp-store-name">${esc(e.displayName || e.modelUsername || e.profileId || e.studioId)}</span>
                <a class="swp-store-url" href="${esc(e.storeUrl)}" target="_blank" rel="noopener">${esc(e.storeUrl)}</a>
                <button class="swp-store-manage-btn wst-edit" data-key="${esc(key)}">edit</button>
                <button class="swp-store-manage-btn wst-delete" data-key="${esc(key)}">delete</button>
              </div>`).join("")}
          </div>`}`;
      document.getElementById("wst-new").onclick = () => renderStoreEditor(null);
      const nameIn = document.getElementById("wst-find-name");
      document.getElementById("wst-find-go").onclick = () => findStores(nameIn.value);
      nameIn.onkeydown = e => { if (e.key === "Enter") findStores(nameIn.value); };
      if (sceneId) gql(`query($id: ID!) { findScene(id: $id) { performers { name gender } } }`, { id: sceneId })
        .then(d => { const p = (d.findScene?.performers || []).find(x => x.gender !== "MALE") || d.findScene?.performers?.[0]; if (p && !nameIn.value) nameIn.value = p.name; })
        .catch(() => {});
      host.content().querySelectorAll(".wst-edit").forEach(b => b.onclick = () => renderStoreEditor({ key: b.dataset.key, ...map[b.dataset.key] }));
      host.content().querySelectorAll(".wst-delete").forEach(b => b.onclick = async () => {
        const next = { ...(await readConfig()).performerStoreMap };
        delete next[b.dataset.key];
        await writeConfig({ performerStoreMap: next });
        renderStoreList();
      });
    }).catch(e => host.setError(e.message));
  }

  async function findStores(name) {
    const esc = host.esc;
    const box = document.getElementById("wst-find-results");
    name = String(name || "").trim();
    host.setError("");
    if (!name) { host.setError("Type a performer name to search for."); return; }
    box.innerHTML = `<p class="swp-hint">Checking the store directories for “${esc(name)}”…</p>`;
    let r;
    try { r = await runTask("Find Stores", { name, source: "stores" }); }
    catch (e) { box.innerHTML = ""; host.setError(e.message); return; }
    box.innerHTML = `
      ${(r.stores || []).length ? `<div class="swp-store-list">${r.stores.map((x, i) => `
        <div class="swp-store-row">
          <span class="swp-store-site-badge">${esc(x.label)}</span>
          <span class="swp-store-name">${esc(x.displayName || "")}${x.sure ? " ✓" : ""} <span class="swp-hint">${x.score ? `${Math.round(x.score * 100)}%` : "from search"}</span></span>
          <a class="swp-store-url" href="${esc(x.storeUrl)}" target="_blank" rel="noopener">${esc(x.storeUrl)}</a>
          ${x.known ? `<span class="swp-hint">already known</span>` : `<button class="swp-store-manage-btn wst-add" data-i="${i}">add</button>`}
        </div>`).join("")}</div>`
      : `<p class="swp-hint">No store found for “${esc(r.name)}”.</p>`}
      ${(r.notes || []).map(n => `<p class="swp-hint">${esc(n)}</p>`).join("")}`;
    box.querySelectorAll(".wst-add").forEach(b => b.onclick = async () => {
      const x = r.stores[+b.dataset.i];
      const entry = { site: x.site, storeUrl: x.storeUrl, displayName: name };
      for (const f of ["modelUsername", "profileId", "studioId", "storeId"]) if (x[f]) entry[f] = x[f];
      if (!entry[storeIdFieldName(x.site)] && x.site !== "goddesssnow") {
        const id = extractStoreIdFromUrl(x.storeUrl, x.site);
        if (id) entry[storeIdFieldName(x.site)] = id;
      }
      const next = { ...(await readConfig()).performerStoreMap };
      let key = normalize(name);
      if (next[key] && next[key].storeUrl !== x.storeUrl) key = `${key}-${x.site}`;   // a second site for this performer
      next[key] = entry;
      await writeConfig({ performerStoreMap: next });
      renderStoreList();
    });
  }

  function renderStoreEditor(item) {
    const esc = host.esc;
    host.setError("");
    host.content().innerHTML = `
      <div class="swp-row"><input id="wst-name" class="swp-input" placeholder="Performer name" value="${esc(item?.displayName || "")}" /></div>
      <div class="swp-row"><input id="wst-url" class="swp-input" placeholder="Store URL (iwantclips, manyvids, clips4sale, goddesssnow)" value="${esc(item?.storeUrl || "")}" /></div>
      <div id="wst-site" class="swp-hint">${item?.site ? `Site: ${siteLabel(item.site)}` : ""}</div>
      <div class="swp-row">
        <button id="wst-save" class="swp-btn swp-btn-primary">${item ? "Save" : "Create"}</button>
        <button id="wst-cancel" class="swp-btn swp-btn-secondary">Cancel</button>
      </div>`;
    const urlInput = document.getElementById("wst-url");
    urlInput.oninput = () => {
      const site = detectSiteFromUrl(urlInput.value.trim());
      document.getElementById("wst-site").textContent = site ? `Site: ${siteLabel(site)}` : (urlInput.value.trim() ? "⚠ Unrecognized domain" : "");
    };
    document.getElementById("wst-cancel").onclick = renderStoreList;
    document.getElementById("wst-save").onclick = async () => {
      const name = document.getElementById("wst-name").value.trim();
      const url = urlInput.value.trim();
      if (!name || !url) { host.setError("Performer name and store URL are both required"); return; }
      const site = detectSiteFromUrl(url);
      if (!site) { host.setError("That URL isn't an iWantClips, ManyVids, Clips4Sale or goddesssnow store"); return; }
      const storeId = extractStoreIdFromUrl(url, site);
      if (!storeId) { host.setError(`Could not read a store id from that ${siteLabel(site)} URL`); return; }
      const next = { ...(await readConfig()).performerStoreMap };
      if (item?.key && item.key !== normalize(name)) delete next[item.key];
      next[normalize(name)] = { site, storeUrl: url, displayName: name, [storeIdFieldName(site)]: storeId };
      await writeConfig({ performerStoreMap: next });
      renderStoreList();
    };
  }

  const timer = setInterval(() => {
    if (!window.StashWorkspacePanel) return;
    clearInterval(timer);
    window.StashWorkspacePanel.addTab({ id: "known-stores", label: "Known Stores", render: (sid, h) => { host = h; sceneId = sid; renderStoreList(); } });
  }, 300);
})();

(function () {
  "use strict";
  if (window._taggingWorkspaceLoaded) return;
  window._taggingWorkspaceLoaded = true;

  // Queue for this browser tab: { ids, i, back }. Skips are not recorded anywhere.
  const KEY = "taggingworkspace.queue";
  const read = () => { try { return JSON.parse(sessionStorage.getItem(KEY)); } catch (_) { return null; } };
  const write = q => sessionStorage.setItem(KEY, JSON.stringify(q));
  const sceneIdOf = path => path.match(/^\/scenes\/(\d+)/)?.[1] || null;
  let openFor = null;

  // The scenes currently shown, in the order Stash shows them.
  function pageSceneIds() {
    const links = document.querySelectorAll(".scene-card a[href], .scene-list a[href], .scene-table a[href], .wall-item a[href]");
    const ids = [...links].map(a => sceneIdOf(new URL(a.href, location.origin).pathname)).filter(Boolean);
    return [...new Set(ids)];
  }

  // A full page load per scene, so nothing from the previous scene carries over.
  const go = q => { write(q); location.assign(`/scenes/${q.ids[q.i]}`); };

  function finish() {
    const q = read();
    sessionStorage.removeItem(KEY);
    location.assign(q?.back || "/scenes");
  }

  async function move(step) {
    const q = read();
    await window.SuperScrape.remember?.(q.ids[q.i]);
    const i = q.i + step;
    if (i < 0) return;
    if (i >= q.ids.length) { window.alert("That was the last scene on this page."); finish(); return; }
    go({ ...q, i });
  }

  function removed(id) {
    const q = read();
    q.ids = q.ids.filter(x => x !== id);
    if (q.i >= q.ids.length) { window.alert("That was the last scene on this page."); finish(); return; }
    go(q);
  }

  function open(id) {
    const q = read();
    openFor = id;
    const buttons = [];
    let busy = 0;
    const bar = window.SuperScrape.open(id, {
      onApplied: () => move(1),
      onDeleted: removed,
      onClose: () => { sessionStorage.removeItem(KEY); openFor = null; },
      // SuperScrape can only run one task at a time, so lock navigation meanwhile.
      onBusy: on => { busy += on ? 1 : -1; buttons.forEach(b => { b.disabled = busy > 0 || b.dataset.off === "1"; }); },
    });
    const pos = document.createElement("div");
    pos.className = "ss-ws-pos";
    pos.textContent = `Tagging workspace: scene ${q.i + 1} of ${q.ids.length} on this page`;
    bar.appendChild(pos);
    const add = (label, onClick, off) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ss-btn ss-btn-secondary";
      b.textContent = label;
      b.onclick = onClick;
      if (off) { b.disabled = true; b.dataset.off = "1"; }
      bar.appendChild(b);
      buttons.push(b);
    };
    add("Previous", () => move(-1), q.i === 0);
    add("Skip", () => move(1));
    add("Delete & Next", () => window.SuperScrape.confirmDelete(id));
    add("Tag manually", () => window.SuperScrape.manual(id));
    add("Exit", finish);
  }

  function startButton() {
    const existing = document.getElementById("tagws-start");
    if (location.pathname !== "/scenes") { existing?.remove(); return; }
    if (existing) return;
    const b = document.createElement("button");
    b.id = "tagws-start";
    b.type = "button";
    b.className = "btn btn-primary";
    b.textContent = "Tagging workspace";
    b.onclick = () => {
      const ids = pageSceneIds();
      if (!ids.length) { window.alert("No scenes found on this page."); return; }
      go({ ids, i: 0, back: location.pathname + location.search });
    };
    document.body.appendChild(b);
  }

  function tick() {
    startButton();
    if (!window.SuperScrape) return;
    const q = read();
    const id = sceneIdOf(location.pathname);
    if (q && id && id === q.ids[q.i]) {
      if (openFor !== id) open(id);
    } else if (openFor) {
      openFor = null;
      window.SuperScrape.close(); // browsed away; the queue is kept
    }
  }

  setInterval(tick, 500);
})();

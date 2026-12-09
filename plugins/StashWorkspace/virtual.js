// virtual.js -- playing virtual scenes (moved from the Marker Scenes plugin).
// A virtual scene has no file; clicking its empty player opens the original
// scene at the virtual scene's start (?t=), and landing on ?t= starts playback.
(function () {
  "use strict";
  if (window._stashWorkspaceVirtual) return;
  window._stashWorkspaceVirtual = true;

  const sceneIdOf = () => location.pathname.match(/^\/scenes\/(\d+)/)?.[1] || null;

  async function gql(query, variables = {}) {
    const r = await fetch("/graphql", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) });
    const j = await r.json();
    if (j.errors) throw new Error(j.errors[0].message);
    return j.data;
  }

  // React Router's history, so the player initializes and ?t= plays.
  function getReactHistory() {
    const fiber = document.querySelector("#root")?._reactRootContainer?._internalRoot?.current;
    if (!fiber) return null;
    let history = null;
    const walk = (node, depth = 0) => {
      if (!node || depth > 100 || history) return;
      try { if (typeof node.memoizedProps?.history?.replace === "function") history = node.memoizedProps.history; } catch (_) {}
      walk(node.child, depth + 1);
      walk(node.sibling, depth + 1);
    };
    walk(fiber);
    return history;
  }

  function whenPresent(find, ms = 10000) {
    if (find()) return;
    const deadline = Date.now() + ms;
    const obs = new MutationObserver(() => { if (find() || Date.now() > deadline) obs.disconnect(); });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  async function handleVirtual(id) {
    let scene;
    try { scene = (await gql(`query($id: ID!) { findScene(id: $id) { urls files { id } } }`, { id })).findScene; } catch (_) { return; }
    if (!scene || scene.files.length) return;
    const link = (scene.urls || []).find(u => /\/scenes\/\d+\?t=\d/.test(u));
    if (!link) return;
    const target = new URL(link);
    const redirect = target.pathname + target.search;
    whenPresent(() => {
      const player = document.querySelector(".VideoPlayer.no-file");
      if (!player || player.dataset.swVirtual) return !!player;
      player.dataset.swVirtual = "1";
      player.style.cursor = "pointer";
      player.title = "Click to play this scene in the original";
      player.addEventListener("click", () => {
        const h = getReactHistory();
        if (h) h.replace(redirect); else location.replace(redirect);
      }, { once: true });
      return true;
    });
  }

  function autoPlay() {
    if (!sceneIdOf() || !location.search.includes("t=")) return;
    whenPresent(() => {
      const v = document.querySelector("video.vjs-tech");
      if (!v) return false;
      v.play().catch(() => { /* browser blocked autoplay */ });
      return true;
    });
  }

  let last = "";
  setInterval(() => {
    const key = location.pathname + location.search;
    if (key === last) return;
    last = key;
    const id = sceneIdOf();
    if (id) { handleVirtual(id); autoPlay(); }
  }, 500);
})();

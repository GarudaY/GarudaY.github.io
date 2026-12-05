(() => {
  const config = window.SNB_PUBLICATION;
  const root = document.getElementById("snb-app");
  if (!root || !config || !window.crypto?.subtle) return;

  const collections = ["updates", "people", "courses", "events", "volunteer", "partners"];
  if (!collections.includes(config.collection)) return;
  const ownedUrl = (value) => {
    try {
      const url = new URL(value, window.location.origin);
      return url.origin === window.location.origin && !url.username && !url.password ? url : null;
    } catch { return null; }
  };
  const source = ownedUrl(config.source);
  const receipt = ownedUrl(config.receipt);
  if (!source || !receipt) return;

  const panel = document.createElement("section");
  panel.className = "snb-publication-status";
  panel.setAttribute("aria-label", "Публікація на сайті");
  const content = document.createElement("div");
  const heading = document.createElement("strong");
  heading.textContent = "Публікація на сайті";
  const state = document.createElement("p");
  state.setAttribute("role", "status");
  const refresh = document.createElement("button");
  refresh.className = "button";
  refresh.type = "button";
  refresh.textContent = "Перевірити стан";
  content.append(heading, state);
  panel.append(content, refresh);
  root.before(panel);

  let generation = 0;
  let retryTimer;
  let retries = 0;
  const retryDelay = 15_000;
  const retryLimit = 8;
  const hashPattern = /^[a-f0-9]{64}$/;
  const states = {
    checking: "Зіставляємо опубліковані дані з поточною збіркою сайту…",
    current: "Збірка сайту містить поточну опубліковану версію цього розділу.",
    pending: "Версія на сайті ще не збігається з WordPress. Зміни з’являться після оновлення збірки.",
    unknown: "Не вдалося перевірити версію на сайті. Збережені зміни залишаються у WordPress.",
  };
  function show(key) {
    if (panel.dataset.state === key) return;
    panel.dataset.state = key;
    state.textContent = states[key];
    refresh.disabled = key === "checking";
  }
  function clearRetry() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  function scheduleRetry() {
    clearRetry();
    if (panel.dataset.state !== "pending" || retries === 0 || document.visibilityState === "hidden") return;
    retryTimer = setTimeout(() => {
      retries--;
      void check({ background: true });
    }, retryDelay);
  }
  async function get(url) {
    const response = await fetch(url, {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: { Accept: "application/json" },
    });
    if (!response.ok || !(response.headers.get("content-type") ?? "").includes("application/json")) {
      throw new Error("Missing JSON publication evidence");
    }
    return response.text();
  }
  async function check({ background = false } = {}) {
    clearRetry();
    const checkGeneration = ++generation;
    if (!background) show("checking");
    try {
      const [publicBody, receiptBody] = await Promise.all([get(source), get(receipt)]);
      const currentFeed = JSON.parse(publicBody);
      const published = JSON.parse(receiptBody);
      const fingerprint = published.collections?.[config.collection];
      if (currentFeed.schemaVersion !== 1 || !Array.isArray(currentFeed.items) ||
          published.schemaVersion !== 1 || typeof fingerprint !== "string" ||
          !hashPattern.test(fingerprint)) throw new Error("Invalid publication evidence");
      const bytes = await window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(publicBody));
      const live = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
      if (checkGeneration === generation) {
        show(live === fingerprint ? "current" : "pending");
        scheduleRetry();
      }
    } catch {
      if (checkGeneration === generation) show("unknown");
    }
  }
  function startCheck() {
    retries = retryLimit;
    return check();
  }
  refresh.addEventListener("click", startCheck);
  window.addEventListener("snb:published-content-changed", startCheck);
  document.addEventListener("visibilitychange", scheduleRetry);
  void startCheck();
})();

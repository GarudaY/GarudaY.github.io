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
  const hashPattern = /^[a-f0-9]{64}$/;
  const states = {
    checking: "Зіставляємо опубліковані дані з поточною збіркою сайту…",
    current: "Поточна збірка цього домену містить опубліковану версію розділу.",
    pending: "Опубліковано в WordPress. Сайт підхопить зміни після оновлення збірки.",
    unknown: "Не вдалося підтвердити версію на сайті. Це не скасовує збереження в WordPress.",
  };
  function show(key) {
    panel.dataset.state = key;
    state.textContent = states[key];
    refresh.disabled = key === "checking";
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
  async function check() {
    const checkGeneration = ++generation;
    show("checking");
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
      if (checkGeneration === generation) show(live === fingerprint ? "current" : "pending");
    } catch {
      if (checkGeneration === generation) show("unknown");
    }
  }
  refresh.addEventListener("click", check);
  window.addEventListener("snb:published-content-changed", check);
  void check();
})();

import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import vm from "node:vm";
import { cmsPublicationReceipt, publicCmsCollections } from "./cms-publication.mjs";

const script = await readFile(new URL(
  "../cms/wordpress/sonnenblume-content/publication-status.js",
  import.meta.url,
), "utf8");
const origin = "https://editor.example.invalid";
const feed = (items) => JSON.stringify({ schemaVersion: 1, items });
const receipt = (body) => JSON.stringify({
  schemaVersion: 1,
  collections: { people: createHash("sha256").update(body).digest("hex") },
});

test("the public build receipt contains only fingerprints of the six validated bodies", () => {
  const raw = new Map(publicCmsCollections.map((name) => [name, feed([{ name, title: "Міст / Brücke" }])]));
  const result = cmsPublicationReceipt(raw, new Date("2026-12-03T19:00:00Z"));
  assert.deepEqual(Object.keys(result.collections), publicCmsCollections);
  assert.equal(result.generatedAt, "2026-12-03T19:00:00.000Z");
  assert.equal(result.collections.people, createHash("sha256").update(raw.get("people")).digest("hex"));
  assert.doesNotMatch(JSON.stringify(result), /Міст|Brücke|example\.invalid/);
  raw.delete("courses");
  assert.throws(() => cmsPublicationReceipt(raw), /courses/);
});

function controller({ source = "/api/people", first = feed([]), marker = receipt(first) } = {}) {
  const listeners = {};
  const requests = [];
  let box, published = first, reported = marker;
  const element = () => ({
    dataset: {},
    attributes: {},
    children: [],
    append(...children) { this.children.push(...children); },
    setAttribute(name, state) { this.attributes[name] = state; },
    addEventListener(name, callback) { this[name] = callback; },
  });
  vm.runInNewContext(script, {
    URL, Uint8Array, TextEncoder, AbortSignal,
    document: {
      getElementById: () => ({ before: (node) => { box = node; } }),
      createElement: element,
    },
    window: {
      location: { origin },
      crypto: webcrypto,
      SNB_PUBLICATION: { collection: "people", source, receipt: "/cms-publication.json" },
      addEventListener: (event, listener) => { listeners[event] = listener; },
    },
    fetch: async (url, options) => {
      requests.push({ url: String(url), options });
      return new Response(url.pathname === "/api/people" ? published : reported, {
        headers: { "content-type": "application/json" },
      });
    },
  });
  return {
    box, requests,
    setFeed: (value) => { published = value; },
    setReceipt: (value) => { reported = value; },
    publish: () => listeners["snb:published-content-changed"]?.(),
    refresh: () => box.children[1].click(),
  };
}

async function stateIs(box, expected) {
  for (let attempt = 0; attempt < 30 && box.dataset.state !== expected; attempt++) {
    await setTimeout(10);
  }
  assert.equal(box.dataset.state, expected);
}

test("the editor shows live, waiting for deployment, then live again", async () => {
  const ui = controller();
  await stateIs(ui.box, "current");
  assert.equal(ui.box.children[0].children[1].attributes.role, "status");
  const modified = feed([{ title: "Опубліковано" }]);
  ui.setFeed(modified);
  await ui.publish();
  await stateIs(ui.box, "pending");
  ui.setReceipt(receipt(modified));
  await ui.refresh();
  await stateIs(ui.box, "current");
  ui.setReceipt("{}");
  await ui.refresh();
  await stateIs(ui.box, "unknown");
  assert.ok(ui.requests.every(({ options }) => options.cache === "no-store" && options.redirect === "error"));
});

test("wrong-origin configuration is never used and missing receipts never claim publication", async () => {
  const foreign = controller({ source: "https://elsewhere.example.invalid/people" });
  assert.equal(foreign.box, undefined);
  assert.deepEqual(foreign.requests, []);
  const unknown = controller({ marker: "{\"schemaVersion\":1,\"collections\":{\"people\":\"invalid\"}}" });
  await stateIs(unknown.box, "unknown");
});

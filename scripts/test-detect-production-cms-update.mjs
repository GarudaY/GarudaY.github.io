import assert from "node:assert/strict";
import test from "node:test";
import { cmsPublicationReceipt, publicCmsCollections } from "./cms-publication.mjs";
import { detectProductionCmsUpdate } from "./detect-production-cms-update.mjs";

const stable = JSON.stringify({ schemaVersion: 1, items: [] });
const altered = JSON.stringify({ schemaVersion: 1, items: [{ slug: "internal-test" }] });
const published = cmsPublicationReceipt(new Map(publicCmsCollections.map((name) => [name, stable])));

function fetcher({ updates = new Map(), receipt = JSON.stringify(published) } = {}) {
  return async (url, options) => {
    assert.equal(url.origin, "https://sonnenblume-mg.com");
    assert.equal(options.redirect, "error");
    if (url.pathname === "/cms-publication.json") {
      return new Response(receipt, { headers: { "content-type": "application/json" } });
    }
    assert.equal(url.pathname, "/index.php");
    const name = url.searchParams.get("rest_route").split("/")[3];
    assert.ok(publicCmsCollections.includes(name));
    return new Response(updates.get(name) ?? stable, { headers: { "content-type": "application/json" } });
  };
}

test("build can be skipped if all published WordPress collections match the website", async () => {
  assert.deepEqual(await detectProductionCmsUpdate(fetcher()), []);
});

test("responds to newly published records or archived records", async () => {
  const updates = new Map([["people", altered], ["partners", altered]]);
  assert.deepEqual(await detectProductionCmsUpdate(fetcher({ updates })), ["people", "partners"]);
});

test("an inconsistent CMS snapshot does not trigger a publish, even if another collection changed", async () => {
  const updates = new Map([["updates", altered], ["volunteer", '{"items":[]}']]);
  await assert.rejects(detectProductionCmsUpdate(fetcher({ updates })), /volunteer \(invalid feed schema\)/);
});

test("an unknown public baseline fails closed", async () => {
  await assert.rejects(detectProductionCmsUpdate(fetcher({ receipt: "{}" })), /Invalid production WordPress publication receipt/);
  await assert.rejects(detectProductionCmsUpdate(fetcher({ receipt: " ".repeat(9000) })), /size limit/);
});

const endpoint = (url) => url.pathname === "/cms-publication.json" ? "receipt" : url.searchParams.get("rest_route").split("/")[3];

test("retries a timed-out receipt and a temporarily unavailable collection", async () => {
  const normal = fetcher({ updates: new Map([["people", altered]]) });
  const calls = new Map();
  const retry = [];
  const waits = [];
  const flaky = async (url, options) => {
    const name = endpoint(url);
    const count = (calls.get(name) ?? 0) + 1;
    calls.set(name, count);
    if (name === "receipt" && count === 1) throw new DOMException("fixture", "TimeoutError");
    if (name === "people" && count === 1) return new Response("Busy", { status: 503, headers: { "Retry-After": "2" } });
    return normal(url, options);
  };
  const changed = await detectProductionCmsUpdate(flaky, {
    wait: async (ms) => waits.push(ms), onRetry: (name, reason) => retry.push([name, reason]),
  });
  assert.deepEqual(changed, ["people"]);
  assert.deepEqual(waits, [750, 2000]);
  assert.deepEqual(retry, [["website receipt", "request timed out"], ["people", "not available as JSON (HTTP 503)"]]);
});

test("a persistently slow feed blocks deployment after three reads and names the feed", async () => {
  const normal = fetcher({ updates: new Map([["people", altered]]) });
  let count = 0;
  await assert.rejects(detectProductionCmsUpdate((url, options) => {
    if (endpoint(url) !== "partners") return normal(url, options);
    count++;
    throw new DOMException("fixture", "TimeoutError");
  }, { wait: async () => {} }), /partners \(request timed out\)/);
  assert.equal(count, 3);
});

test("does not hammer a throttled WordPress endpoint or retry an invalid feed", async () => {
  const normal = fetcher({ updates: new Map([["courses", "{}"]]) });
  const calls = new Map();
  await assert.rejects(detectProductionCmsUpdate((url, options) => {
    const name = endpoint(url);
    calls.set(name, (calls.get(name) ?? 0) + 1);
    return name === "people" ? new Response("Slow down", { status: 429, headers: { "Retry-After": "120" } }) : normal(url, options);
  }, { wait: async () => { throw new Error("must not retry"); } }), /people .*HTTP 429.*courses \(invalid feed schema\)/);
  assert.equal(calls.get("people"), 1);
  assert.equal(calls.get("courses"), 1);
});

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

import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import {
  applyReviewMedia,
  planReviewMedia,
} from "./apply-staging-review-media.mjs";

const stage = "https://staging.sonnenblume-mg.com/wp-content/uploads/2026/09/";
const oldMedia = [
  ["courses", "maliuvannia-daniil-babych", "snb-children-art-exhibition.jpg"],
  ["courses", "khoreohrafiia-studiia-mriya", "snb-community-festival.jpg"],
  ["people", "natalia-petrova", "snb-natalia-petrova-768x1024.webp"],
];

async function sample() {
  const calls = [];
  const bySection = { courses: [], people: [] };
  const file = await sharp({
    create: { width: 48, height: 48, channels: 3, background: "#090c0e" },
  })
    .webp()
    .toBuffer();
  const bytes = new Map();
  const urls = new Map();
  for (const [index, [section, slug, name]] of oldMedia.entries()) {
    const id = 1 + index;
    const live = {
      slug,
      contentId:
        section === "people" ? "person-natalia-petrova" : `course-${index}`,
      ...(section === "people" && { relatedCourseIds: [] }),
      title: { uk: "Не змінювати", de: "Nicht ändern" },
      imageId: id,
      imageAlt: { uk: "Фото", de: "Foto" },
      imageFocus: 50,
    };
    bySection[section].push({
      id,
      revision: 3,
      hasChanges: false,
      hasLive: true,
      archived: false,
      data: live,
      live,
    });
    bytes.set(name, file);
    urls.set(id, stage + name);
  }
  const clone = (x) => structuredClone(x);
  const client = {
    list: async (section) => clone(bySection[section]),
    listPublic: async (section) =>
      bySection[section].map(({ live }) => ({
        id: live.contentId,
        slug: live.slug,
        ...(section === "courses" && {
          teacherIds:
            live.contentId === "course-0" ? ["person-natalia-petrova"] : [],
        }),
        ...(section === "people" && { relatedCourseIds: ["course-0"] }),
        image: {
          url: urls.get(live.imageId),
          alt: clone(live.imageAlt),
          focus: live.imageFocus,
        },
      })),
    image: async (url) => bytes.get(url.pathname.split("/").at(-1)),
    async upload(name, photo) {
      calls.push(["upload", name]);
      const id = 100 + calls.length;
      urls.set(id, stage + name);
      bytes.set(name, photo);
      return id;
    },
    async publish(section, id, revision, data) {
      calls.push(["publish", section, id, revision]);
      const current = bySection[section].find((item) => item.id === id);
      assert.equal(current.revision, revision);
      const saved =
        section === "people"
          ? { ...data, relatedCourseIds: ["course-0"] }
          : data;
      current.live = clone(saved);
      current.data = clone(saved);
      current.revision++;
      return clone(current);
    },
  };
  return { client, calls, bySection, urls };
}

test("the exact planned media changes write a rollback receipt first and can be verified idempotently", async () => {
  const { client, calls, bySection } = await sample();
  const plan = await planReviewMedia(client);
  assert.equal(plan.length, 3);
  assert.equal(calls.length, 0);
  await applyReviewMedia(client, plan, async (receipt) => {
    assert.equal(receipt.records.length, 3);
    assert.ok(
      receipt.records.every(
        (record) => record.revision === 3 && record.before.imageFocus === 50,
      ),
    );
    assert.equal(calls.length, 0);
    calls.push(["receipt"]);
  });
  assert.equal(calls.filter(([kind]) => kind === "upload").length, 2);
  assert.equal(calls.filter(([kind]) => kind === "publish").length, 3);
  assert.equal(bySection.people[0].live.imageFocus, 26);
  assert.equal(bySection.people[0].live.imageId, 3);
  assert.deepEqual(bySection.people[0].live.relatedCourseIds, ["course-0"]);
  assert.equal(bySection.courses[0].live.title.de, "Nicht ändern");
  assert.deepEqual(await planReviewMedia(client), []);
});

test("drafts, out-of-scope media and concurrent edits are not overwritten", async () => {
  const { client, calls, bySection, urls } = await sample();
  bySection.people[0].hasChanges = true;
  await assert.rejects(
    planReviewMedia(client),
    /changed or ambiguous record: natalia-petrova/,
  );
  bySection.people[0].hasChanges = false;
  urls.set(
    3,
    "https://sonnenblume-mg.com/wp-content/uploads/2026/09/portrait.webp",
  );
  await assert.rejects(
    planReviewMedia(client),
    /outside the staging media library/,
  );
  urls.set(3, stage + oldMedia[2][2]);
  const plan = await planReviewMedia(client);
  await assert.rejects(
    applyReviewMedia(client, plan, async () => {
      throw new Error("receipt unavailable");
    }),
    /receipt unavailable/,
  );
  assert.deepEqual(calls, []);
  bySection.courses[0].revision = 4;
  await assert.rejects(
    applyReviewMedia(client, plan, async () => {}),
    /Record changed after planning: maliuvannia-daniil-babych/,
  );
  assert.deepEqual(calls, []);
  assert.equal(bySection.courses[0].live.imageId, 1);
  assert.equal(bySection.courses[1].live.imageId, 2);
  assert.equal(bySection.people[0].live.imageFocus, 50);
});

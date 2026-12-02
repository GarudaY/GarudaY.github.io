import assert from "node:assert/strict";
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import sharp from "sharp";
import { courses } from "../src/content/mock/courses.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const staging = new URL("https://staging.sonnenblume-mg.com");
const changes = [
  {
    section: "courses",
    slug: "maliuvannia-daniil-babych",
    oldFile: "snb-children-art-exhibition.jpg",
  },
  {
    section: "courses",
    slug: "khoreohrafiia-studiia-mriya",
    oldFile: "snb-community-festival.jpg",
  },
  { section: "people", slug: "natalia-petrova", focus: 26 },
];

function mediaFields(data) {
  const { imageId, imageAlt, imageFocus } = data;
  return { imageId, imageAlt, imageFocus };
}

function nonMedia(data) {
  const other = { ...data };
  for (const key of ["imageId", "imageAlt", "imageFocus"]) delete other[key];
  return other;
}

const sortedIds = (ids) => (Array.isArray(ids) ? [...ids].sort() : null);

function siteImage(value) {
  const url = new URL(value);
  if (
    url.origin !== staging.origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.startsWith("/wp-content/uploads/")
  )
    throw new Error("Review image is outside the staging media library");
  return url;
}

const thumbnail = (input) =>
  sharp(input, { limitInputPixels: 40_000_000 })
    .autoOrient()
    .resize(32, 32, { fit: "fill" })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer();

async function samePhoto(actual, approved) {
  const [a, b] = await Promise.all([thumbnail(actual), thumbnail(approved)]);
  return (
    a.length === b.length &&
    a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length <= 8
  );
}

export async function planReviewMedia(client) {
  const groups = {};
  for (const section of ["courses", "people"]) {
    groups[section] = {
      editor: await client.list(section),
      public: await client.listPublic(section),
    };
  }
  const plan = [];
  for (const target of changes) {
    const records = groups[target.section];
    const matches = records.editor.filter(
      (item) => item.data?.slug === target.slug,
    );
    const publicMatches = records.public.filter(
      (item) => item.slug === target.slug,
    );
    const item = matches[0];
    const published = publicMatches[0];
    if (
      matches.length !== 1 ||
      publicMatches.length !== 1 ||
      !item.hasLive ||
      item.archived ||
      item.hasChanges ||
      !item.live ||
      !published.image ||
      !Number.isSafeInteger(item.id) ||
      !Number.isSafeInteger(item.revision) ||
      item.live.imageFocus !== published.image.focus
    )
      throw new Error(
        `Missing, archived, changed or ambiguous record: ${target.slug}`,
      );

    const url = siteImage(published.image.url);
    const before = mediaFields(item.live);
    if (target.section === "people") {
      // Courses own the relationship. Publishing a person rehydrates this stored field
      // from courses even when it was already present on that person's public profile.
      const relatedCourseIds = groups.courses.public
        .filter((course) => course.teacherIds?.includes(item.live.contentId))
        .map((course) => course.id)
        .sort();
      if (
        !isDeepStrictEqual(
          sortedIds(published.relatedCourseIds),
          relatedCourseIds,
        )
      ) {
        throw new Error(`Public course links disagree: ${target.slug}`);
      }
      if (before.imageFocus === target.focus) continue;
      if (
        before.imageFocus !== 50 ||
        !/^snb-natalia-petrova(?:-\d+x\d+)?\.webp$/.test(
          path.basename(url.pathname),
        )
      ) {
        throw new Error(`Portrait was changed elsewhere: ${target.slug}`);
      }
      plan.push({
        ...target,
        item,
        before,
        image: null,
        relatedCourseIds,
        patch: { imageFocus: target.focus },
      });
      continue;
    }

    const image = courses.find((course) => course.slug === target.slug)?.image;
    if (
      !image?.src.startsWith("/images/community/") ||
      !image.src.endsWith(".webp")
    ) {
      throw new Error(`Approved local asset is missing: ${target.slug}`);
    }
    const approved = await readFile(path.join(root, "public", image.src));
    const alreadyApproved = await samePhoto(await client.image(url), approved);
    if (
      !alreadyApproved &&
      (path.basename(url.pathname) !== target.oldFile ||
        before.imageFocus !== 50)
    ) {
      throw new Error(`Cover was changed elsewhere: ${target.slug}`);
    }
    const patch = { imageAlt: image.alt, imageFocus: image.focus ?? 50 };
    if (
      alreadyApproved &&
      before.imageFocus === patch.imageFocus &&
      before.imageAlt?.uk === patch.imageAlt.uk &&
      before.imageAlt?.de === patch.imageAlt.de
    )
      continue;
    plan.push({
      ...target,
      item,
      before,
      image: alreadyApproved ? null : approved,
      name: path.basename(image.src),
      patch,
    });
  }
  return plan;
}

export async function applyReviewMedia(client, plan, saveReceipt) {
  await saveReceipt({
    site: staging.origin,
    savedAt: new Date().toISOString(),
    records: plan.map(({ section, slug, item, before }) => ({
      section,
      slug,
      id: item.id,
      revision: item.revision,
      before,
    })),
  });
  for (const {
    section,
    slug,
    item,
    image,
    name,
    patch,
    relatedCourseIds,
  } of plan) {
    const fresh = (await client.list(section)).find(
      (candidate) => candidate.id === item.id,
    );
    if (
      !fresh?.hasLive ||
      fresh.hasChanges ||
      fresh.archived ||
      fresh.revision !== item.revision
    ) {
      throw new Error(`Record changed after planning: ${slug}`);
    }
    const upload = image ? { imageId: await client.upload(name, image) } : {};
    const data = { ...item.live, ...patch, ...upload };
    const updated = await client.publish(section, item.id, item.revision, data);
    const actual = nonMedia(updated.live);
    const expected = nonMedia(item.live);
    if (relatedCourseIds) {
      actual.relatedCourseIds = sortedIds(actual.relatedCourseIds);
      expected.relatedCourseIds = relatedCourseIds;
    }
    if (!isDeepStrictEqual(actual, expected)) {
      const fields = [
        ...new Set([...Object.keys(actual), ...Object.keys(expected)]),
      ].filter((key) => !isDeepStrictEqual(actual[key], expected[key]));
      throw new Error(
        `Non-media fields changed: ${slug} (${fields.join(", ")})`,
      );
    }
    assert.deepEqual(
      mediaFields(updated.live),
      mediaFields(data),
      `Photo values differ after saving: ${slug}`,
    );
    const published = (await client.listPublic(section)).find(
      (record) => record.slug === slug,
    );
    if (
      relatedCourseIds &&
      !isDeepStrictEqual(
        sortedIds(published?.relatedCourseIds),
        relatedCourseIds,
      )
    ) {
      throw new Error(`Public course links changed: ${slug}`);
    }
    const visible = published?.image;
    assert.equal(
      visible?.focus,
      data.imageFocus,
      `Public image focus differs: ${slug}`,
    );
    assert.deepEqual(
      visible?.alt,
      data.imageAlt,
      `Public alt text differs: ${slug}`,
    );
    const verifiedBytes = await client.image(siteImage(visible.url));
    if (image)
      assert.ok(
        await samePhoto(verifiedBytes, image),
        `Wrong image in the public feed: ${slug}`,
      );
    console.log(`Verified staging update: ${slug}`);
  }
}

async function clientForStaging(environment = process.env) {
  const [httpUser, httpPassword, wpUser, wpPassword] = [
    "SNB_HTTP_USER",
    "SNB_HTTP_PASSWORD",
    "SNB_WP_USER",
    "SNB_WP_PASSWORD",
  ].map((key) => environment[key]);
  if (!httpUser || !httpPassword || !wpUser || !wpPassword) {
    throw new Error(
      "Set staging-only SNB_HTTP_USER, SNB_HTTP_PASSWORD, SNB_WP_USER and SNB_WP_PASSWORD in the process environment",
    );
  }
  const auth = `Basic ${Buffer.from(`${httpUser}:${httpPassword}`).toString("base64")}`;
  const cookies = new Map();
  let nonce;
  async function request(target, options) {
    const url = new URL(target, staging);
    if (url.origin !== staging.origin || url.username || url.password)
      throw new Error("Refusing a request outside staging");
    const response = await fetch(url, {
      ...options,
      redirect: "manual",
      signal: AbortSignal.timeout(45_000),
      headers: {
        Authorization: auth,
        Cookie: [...cookies]
          .map(([key, value]) => `${key}=${value}`)
          .join("; "),
        ...(nonce && { "X-WP-Nonce": nonce }),
        ...options?.headers,
      },
    });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";", 1)[0];
      const equal = pair.indexOf("=");
      if (equal > 0) cookies.set(pair.slice(0, equal), pair.slice(equal + 1));
    }
    nonce = response.headers.get("X-WP-Nonce") || nonce;
    return response;
  }
  async function api(endpoint, options) {
    const url = new URL("/index.php", staging);
    url.searchParams.set("rest_route", endpoint);
    const response = await request(url, options);
    if (!response.ok)
      throw new Error(
        `Staging ${options?.method ?? "GET"} ${endpoint}: HTTP ${response.status}`,
      );
    return response.json();
  }
  const loginPage = await request("/wp-login.php");
  if (!loginPage.ok)
    throw new Error(`Staging login page: HTTP ${loginPage.status}`);
  await loginPage.body?.cancel();
  const adminPage = "/wp-admin/admin.php?page=sonnenblume-courses";
  const login = await request("/wp-login.php", {
    method: "POST",
    body: new URLSearchParams({
      log: wpUser,
      pwd: wpPassword,
      testcookie: "1",
      redirect_to: new URL(adminPage, staging).href,
    }),
  });
  await login.body?.cancel();
  if (login.status !== 302)
    throw new Error(`Staging WordPress sign-in: HTTP ${login.status}`);
  const admin = await request(adminPage);
  const config =
    admin.ok &&
    (await admin.text()).match(/window\.SNB_CONTENT\s*=\s*(\{[^\n]+\});/);
  if (!config) throw new Error("Staging editor session or role is missing");
  nonce = JSON.parse(config[1]).nonce;
  if (typeof nonce !== "string" || !nonce)
    throw new Error("Staging editor nonce is missing");
  const prefix = "/sonnenblume/v1/";
  return {
    list: async (section) => (await api(`${prefix}${section}`)).items,
    listPublic: async (section) =>
      (await api(`${prefix}${section}/public`)).items,
    async image(url) {
      const response = await request(siteImage(url));
      const length = Number(response.headers.get("content-length"));
      if (
        !response.ok ||
        !response.headers.get("content-type")?.startsWith("image/") ||
        length > 16 * 1024 * 1024
      ) {
        await response.body?.cancel();
        throw new Error(
          `Staging image response did not pass checks: HTTP ${response.status}`,
        );
      }
      const chunks = [];
      let total = 0;
      for await (const chunk of response.body) {
        total += chunk.byteLength;
        if (total > 16 * 1024 * 1024)
          throw new Error("Staging image exceeds 16 MiB");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    },
    async upload(name, body) {
      const result = await api("/wp/v2/media", {
        method: "POST",
        headers: {
          "Content-Type": "image/webp",
          "Content-Disposition": `attachment; filename="${name}"`,
        },
        body,
      });
      assert.ok(
        Number.isSafeInteger(result.id) && result.id > 0,
        "Staging upload did not return an attachment ID",
      );
      return result.id;
    },
    publish: (section, id, revision, data) =>
      api(`${prefix}${section}/${id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "publish", revision, data }),
      }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (
    args.length &&
    (args.length !== 3 ||
      args[0] !== "--apply" ||
      args[1] !== "--receipt" ||
      !path.isAbsolute(args[2]))
  ) {
    throw new Error(
      "Use no arguments for a dry run, or --apply --receipt <absolute private JSON path>",
    );
  }
  let receipt;
  if (args.length) {
    const parent = await realpath(path.dirname(args[2]));
    const workspace = await realpath(root);
    const relative = path.relative(workspace, parent);
    if (
      !relative ||
      (!relative.startsWith(`..${path.sep}`) &&
        relative !== ".." &&
        !path.isAbsolute(relative))
    ) {
      throw new Error(
        "Save the staging rollback receipt outside the repository",
      );
    }
    receipt = path.join(parent, path.basename(args[2]));
  }
  const client = await clientForStaging();
  const plan = await planReviewMedia(client);
  console.log(
    `Staging media changes pending: ${plan.map(({ slug }) => slug).join(", ") || "none"}`,
  );
  if (receipt && plan.length) {
    await applyReviewMedia(client, plan, (contents) =>
      writeFile(receipt, JSON.stringify(contents, null, 2), {
        flag: "wx",
        mode: 0o600,
      }),
    );
  } else console.log("No changes written.");
}

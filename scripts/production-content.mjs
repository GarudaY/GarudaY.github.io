import { readFile } from "node:fs/promises";
import path from "node:path";

export const productionContentFile = ".production-content.json";
const editorialOrigins = new Set([
  "https://staging.sonnenblume-mg.com",
  "https://sonnenblume-mg.com",
]);
const eventSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export async function describeProductionContent(snapshot, directory) {
  const source = editorialOrigins.has(snapshot.origin && new URL(snapshot.origin).origin)
    ? "editorial"
    : "rehearsal";
  const registrations = [];
  for (const event of snapshot.events?.items ?? []) {
    if (event.eventStatus !== "upcoming" || !event.capacity) continue;
    if (!eventSlug.test(event.slug)) throw new Error("Invalid event address in export snapshot");
    const pages = await Promise.all(
      ["de", "uk"].map((locale) =>
        readFile(path.join(directory, locale, "events", event.slug, "index.html"), "utf8"),
      ),
    );
    const open = pages.map((page) => page.includes('id="event-registration"'));
    if (open[0] !== open[1]) {
      throw new Error(`Registration UI differs by language for ${event.slug}`);
    }
    if (open[0]) {
      registrations.push({
        slug: event.slug,
        capacity: event.capacity,
        startsAt: event.startsAt,
      });
    }
  }
  return validateProductionContent({ schema: 1, source, registrations });
}

export function validateProductionContent(content) {
  if (
    content?.schema !== 1 ||
    !["editorial", "rehearsal"].includes(content.source) ||
    !Array.isArray(content.registrations) ||
    content.registrations.length > 200
  ) {
    throw new Error("Invalid production content metadata");
  }
  const seen = new Set();
  for (const event of content.registrations) {
    if (
      typeof event?.slug !== "string" || event.slug.length > 120 ||
      !eventSlug.test(event.slug) || seen.has(event.slug) ||
      !Number.isInteger(event.capacity) || event.capacity < 1 || event.capacity > 500 ||
      typeof event.startsAt !== "string" ||
      !Number.isFinite(Date.parse(event.startsAt))
    ) {
      throw new Error("Invalid or duplicate event registration in production content metadata");
    }
    seen.add(event.slug);
  }
  return content;
}

export async function verifyProductionRegistrations(content, siteUrl, fetchImpl = fetch) {
  if (!content || content.source !== "editorial") {
    throw new Error("A fresh build from the association's editorial WordPress is required.");
  }
  const { registrations } = validateProductionContent(content);
  if (!registrations.length) return 0;
  const api = new URL("/wp-json/sonnenblume/v1/", siteUrl);
  const getJson = async (route) => {
    const response = await fetchImpl(new URL(route, api), {
      headers: { accept: "application/json" },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error(`${route} returned HTTP ${response.status}`);
    return response.json();
  };
  const published = await getJson("events/public");
  if (published?.schemaVersion !== 1 || !Array.isArray(published.items)) {
    throw new Error("Production WordPress returned an invalid public event catalog.");
  }
  const events = new Map(published.items.map((event) => [event?.slug, event]));
  const sameStart = (first, second) =>
    first === second ||
    (typeof second === "string" && first.includes("T") && second.includes("T") &&
      Date.parse(first) === Date.parse(second));
  for (const { slug, capacity, startsAt } of registrations) {
    const event = events.get(slug);
    if (event?.eventStatus !== "upcoming" || event.capacity !== capacity || !sameStart(startsAt, event.startsAt)) {
      throw new Error(`Production WordPress event ${slug} is missing or its status, capacity or start time differs.`);
    }
  }
  for (let offset = 0; offset < registrations.length; offset += 4) {
    await Promise.all(registrations.slice(offset, offset + 4).map(async ({ slug, capacity }) => {
      const availability = await getJson(`registrations?event=${encodeURIComponent(slug)}`);
      if (
        availability?.eventSlug !== slug || availability.capacity !== capacity ||
        !Number.isInteger(availability.remainingSeats) || availability.remainingSeats < 0 ||
        availability.remainingSeats > capacity
      ) {
        throw new Error(`Production WordPress returned invalid availability for ${slug}.`);
      }
    }));
  }
  return registrations.length;
}

export async function verifyClosedProductionRegistrations(previous, next, siteUrl, fetchImpl = fetch) {
  const stillOpen = new Set(validateProductionContent(next).registrations.map(({ slug }) => slug));
  const closed = validateProductionContent(previous).registrations.filter(({ slug }) => !stillOpen.has(slug));
  for (let offset = 0; offset < closed.length; offset += 4) {
    await Promise.all(closed.slice(offset, offset + 4).map(async ({ slug }) => {
      const endpoint = new URL("/wp-json/sonnenblume/v1/registrations", siteUrl);
      endpoint.searchParams.set("event", slug);
      const response = await fetchImpl(endpoint, {
        headers: { accept: "application/json" },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
      const status = response.status;
      if (status === 404 && (await response.json().catch(() => null))?.code === "event_unavailable") return;
      await response.body?.cancel().catch(() => {});
      throw new Error(`Production has not confirmed registration is closed for ${slug} (HTTP ${status}).`);
    }));
  }
  return closed.length;
}

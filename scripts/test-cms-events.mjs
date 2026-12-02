import assert from "node:assert/strict";
import test from "node:test";
import { parseCmsEvents } from "../src/lib/cms-events.ts";
import { applyEventSchedule, eventRegistrationIsOpen } from "../src/lib/event-schedule.ts";

const cms = new URL("https://cms.example.org/");
const event = (slug = "fixture") => ({
  id: `event-${slug}`,
  slug,
  eventStatus: "upcoming",
  category: "community",
  title: { uk: "Подія", de: "Veranstaltung" },
  summary: { uk: "Короткий опис", de: "Kurzbeschreibung" },
  description: { uk: "Повний опис", de: "Vollständige Beschreibung" },
  startsAt: "2026-10-18T15:00:00+02:00",
  endsAt: "2026-10-18T17:00:00+02:00",
  location: { uk: "Mönchengladbach", de: "Mönchengladbach" },
  price: { uk: "Безкоштовно", de: "Kostenfrei" },
  registrationLabel: { uk: "Дізнатися більше", de: "Mehr erfahren" },
  capacity: 0,
  seatsAvailable: 0,
  contactEmail: "kontakt@sonnenblume-mg.com",
  image: {
    url: "https://cms.example.org/wp-content/uploads/event.webp",
    alt: { uk: "Учасники події", de: "Teilnehmende" },
    focus: 50,
  },
  gallery: [],
  relatedArticleIds: [],
  relatedCourseIds: [],
  isFeatured: true,
  order: 10,
  createdAt: "2026-09-15T12:00:00+00:00",
  updatedAt: "2026-09-15T12:00:00+00:00",
});
const parse = (items) => parseCmsEvents({ schemaVersion: 1, items }, cms);

test("static WordPress availability uses the REST route and preserves the event query", async () => {
  const previousMode = process.env.NEXT_PUBLIC_API_MODE;
  const previousBase = process.env.NEXT_PUBLIC_API_BASE_URL;
  process.env.NEXT_PUBLIC_API_MODE = "wordpress";
  process.env.NEXT_PUBLIC_API_BASE_URL = "https://sonnenblume.example";
  try {
    const { apiUrl } = await import("../src/lib/api-url.ts");
    assert.equal(
      apiUrl("/api/registrations?event=fixture"),
      "https://sonnenblume.example/wp-json/sonnenblume/v1/registrations?event=fixture",
    );
  } finally {
    if (previousMode === undefined) delete process.env.NEXT_PUBLIC_API_MODE;
    else process.env.NEXT_PUBLIC_API_MODE = previousMode;
    if (previousBase === undefined) delete process.env.NEXT_PUBLIC_API_BASE_URL;
    else process.env.NEXT_PUBLIC_API_BASE_URL = previousBase;
  }
});

test("a timed event stops accepting registrations at its start, then moves to the archive", () => {
  const [entry] = parse([{ ...event(), capacity: 2, seatsAvailable: 2 }]);
  assert.equal(eventRegistrationIsOpen(entry, new Date("2026-10-18T12:59:59Z")), true);
  const start = new Date("2026-10-18T13:00:00Z");
  assert.equal(eventRegistrationIsOpen(entry, start), false);
  assert.equal(applyEventSchedule(entry, start).eventStatus, "upcoming");
  const ended = applyEventSchedule(entry, new Date("2026-10-18T15:00:00Z"));
  assert.equal(ended.eventStatus, "past");
  assert.equal(ended.archiveType, "announcement");
  assert.equal(ended.capacity, 0);
});

test("date-only events use Berlin's calendar day rather than UTC midnight", () => {
  const [entry] = parse([{ ...event(), startsAt: "2026-07-20", endsAt: undefined, capacity: 2, seatsAvailable: 2 }]);
  assert.equal(eventRegistrationIsOpen(entry, new Date("2026-07-20T21:59:59Z")), true);
  assert.equal(eventRegistrationIsOpen(entry, new Date("2026-07-20T22:00:00Z")), false);
  assert.equal(applyEventSchedule(entry, new Date("2026-07-20T22:00:00Z")).eventStatus, "past");
});

test("bilingual event maps to the public site contract", () => {
  const [result] = parse([event()]);
  assert.equal(result.status, "published");
  assert.equal(result.image.src, event().image.url);
  assert.equal(result.seo.title.de, "Veranstaltung");
  assert.equal("order" in result, false);
});

test("event identity, dates and editable capacity stay safe", () => {
  const duplicate = event();
  assert.throws(() => parse([duplicate, duplicate]));
  const reversed = event();
  reversed.endsAt = "2026-10-18T14:00:00+02:00";
  assert.throws(() => parse([reversed]));
  const registration = event();
  registration.capacity = 50;
  registration.seatsAvailable = 40;
  assert.equal(parse([registration])[0].capacity, 50);
  const invalidCapacity = event();
  invalidCapacity.seatsAvailable = 1;
  assert.throws(() => parse([invalidCapacity]));
  const legacy = event("muzychna-zustrich-2025");
  legacy.id = "event-music-meeting-2025";
  assert.equal(parse([legacy])[0].id, "event-music-meeting-2025");
});

test("event covers and every gallery image must use the CMS media library", () => {
  const value = event();
  value.gallery = [
    {
      url: "https://cms.example.org/wp-content/uploads/gallery.jpg",
      alt: { uk: "Фото", de: "Foto" },
      focus: 40,
    },
  ];
  assert.equal(parse([value])[0].gallery.length, 1);
  value.gallery[0].url = "https://evil.example/wp-content/uploads/gallery.jpg";
  assert.throws(() => parse([value]));
  value.gallery[0].url =
    "https://cms.example.org/wp-content/uploads/gallery.jpg?token=secret";
  assert.throws(() => parse([value]));
});

import type { Event } from "../types/content";

const berlinDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Berlin",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function hasPassed(value: string, now: Date) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value < berlinDate.format(now);
  }
  return Date.parse(value) <= now.getTime();
}

export function applyEventSchedule(event: Event, now = new Date()): Event {
  if (
    event.eventStatus !== "upcoming" ||
    !hasPassed(event.endsAt || event.startsAt, now)
  ) {
    return event;
  }
  return {
    ...event,
    eventStatus: "past",
    archiveType: event.gallery.length ? event.archiveType : "announcement",
    capacity: 0,
    seatsAvailable: 0,
  };
}

export function eventRegistrationIsOpen(event: Event, now = new Date()) {
  return (
    event.eventStatus === "upcoming" &&
    event.capacity > 0 &&
    !hasPassed(event.startsAt, now)
  );
}

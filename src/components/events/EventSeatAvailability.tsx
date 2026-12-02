"use client";

import { useCallback, useEffect, useState } from "react";
import type { Locale } from "@/i18n/config";
import { apiUrl } from "@/lib/api-url";
import type { RegistrationAvailability } from "@/types/operations";

export function EventSeatAvailability({
  eventSlug,
  locale,
}: {
  eventSlug: string;
  locale: Locale;
}) {
  const [availability, setAvailability] = useState<
    RegistrationAvailability | "loading" | "closed" | "unavailable"
  >("loading");

  const refresh = useCallback(async () => {
    try {
      const response = await fetch(
        apiUrl(`/api/registrations?event=${encodeURIComponent(eventSlug)}`),
        { cache: "no-store" },
      );
      if (response.ok) {
        setAvailability((await response.json()) as RegistrationAvailability);
      } else {
        setAvailability(response.status === 404 ? "closed" : "unavailable");
      }
    } catch {
      setAvailability("unavailable");
    }
  }, [eventSlug]);

  useEffect(() => {
    const initialRefresh = window.setTimeout(() => void refresh(), 0);
    window.addEventListener("registration:changed", refresh);
    return () => {
      window.clearTimeout(initialRefresh);
      window.removeEventListener("registration:changed", refresh);
    };
  }, [refresh]);

  const isUk = locale === "uk";
  if (typeof availability === "string") {
    const messages = {
      loading: isUk
        ? "Перевіряємо вільні місця…"
        : "Freie Plätze werden geprüft…",
      closed: isUk ? "Реєстрацію закрито." : "Die Anmeldung ist geschlossen.",
      unavailable: isUk
        ? "Не вдалося перевірити вільні місця."
        : "Freie Plätze konnten nicht abgerufen werden.",
    };
    return <span aria-live="polite">{messages[availability]}</span>;
  }

  return (
    <span aria-live="polite">
      {isUk
        ? `Вільні місця: ${availability.remainingSeats} із ${availability.capacity}`
        : `Freie Plätze: ${availability.remainingSeats} von ${availability.capacity}`}
      {availability.waitlistPeople > 0 ? (
        <span className="mt-1 block text-xs">
          {locale === "uk"
            ? `у черзі: ${availability.waitlistPeople}`
            : `Warteliste: ${availability.waitlistPeople}`}
        </span>
      ) : null}
      {availability.remainingSeats === 0 ? (
        <span className="mt-1 block text-xs font-medium">
          {isUk
            ? "Нові заявки потраплять у чергу."
            : "Neue Anmeldungen kommen auf die Warteliste."}
        </span>
      ) : null}
    </span>
  );
}

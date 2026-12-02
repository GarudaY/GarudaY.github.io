import { CalendarCheck2, Hash, UsersRound } from "lucide-react";
import type { Locale } from "@/i18n/config";
import { cn } from "@/lib/cn";

export function RegistrationFacts({
  locale,
  registration,
}: {
  locale: Locale;
  registration: { reference: string; participants: number; createdAt: string };
}) {
  const isUk = locale === "uk";
  const created = new Intl.DateTimeFormat(isUk ? "uk-UA" : "de-DE", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Europe/Berlin",
  }).format(new Date(registration.createdAt));
  const facts = [
    {
      label: isUk ? "Номер" : "Nummer",
      value: registration.reference,
      Icon: Hash,
    },
    {
      label: isUk ? "Учасники" : "Personen",
      value: registration.participants,
      Icon: UsersRound,
    },
    {
      label: isUk ? "Створено" : "Erstellt",
      value: created,
      Icon: CalendarCheck2,
      wide: true,
    },
  ];

  return (
    <dl className="mt-7 grid gap-4 text-sm text-ink-muted sm:grid-cols-2">
      {facts.map(({ label, value, Icon, wide }) => (
        <div
          key={label}
          className={cn(
            "relative rounded-[12px] bg-surface-muted py-4 pr-4 pl-12",
            wide && "sm:col-span-2",
          )}
        >
          <dt className="font-semibold text-blue-strong">
            <Icon
              aria-hidden="true"
              className="absolute top-4 left-4 h-5 w-5 text-blue"
            />
            {label}
          </dt>
          <dd className="wrap-anywhere">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

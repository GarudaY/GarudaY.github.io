import { Mail, MapPin, Phone } from "lucide-react";
import type { Locale } from "@/i18n/config";
import { t } from "@/lib/localize";
import type { ContactSettings } from "@/types/content";
import { Card } from "@/components/ui/Card";

export function ContactCard({
  contact,
  locale,
}: {
  contact: ContactSettings;
  locale: Locale;
}) {
  const isUk = locale === "uk";
  const entries = [
    {
      label: isUk ? "Загальні питання" : "Allgemeine Anfragen",
      value: contact.email,
      href: `mailto:${contact.email}`,
      Icon: Mail,
    },
    {
      label: isUk ? "Курси та запис" : "Kurse und Anmeldung",
      value: contact.coursesEmail,
      href: `mailto:${contact.coursesEmail}`,
      Icon: Mail,
    },
    {
      label: isUk ? "Правління та партнерство" : "Vorstand und Partnerschaft",
      value: contact.boardEmail,
      href: `mailto:${contact.boardEmail}`,
      Icon: Mail,
    },
  ];
  if (contact.phone) {
    entries.push({
      label: isUk ? "Телефон" : "Telefon",
      value: contact.phone,
      href: `tel:${contact.phone.replaceAll(" ", "")}`,
      Icon: Phone,
    });
  }
  entries.push({
    label: isUk ? "Адреса" : "Adresse",
    value: t(contact.address, locale),
    href: "",
    Icon: MapPin,
  });

  return (
    <Card className="p-5">
      <h2 className="text-xl font-bold text-blue-strong">
        {isUk ? "Контактні дані" : "Kontaktdaten"}
      </h2>
      <dl className="mt-5 grid gap-4 text-sm text-ink-muted">
        {entries.map(({ label, value, href, Icon }) => (
          <div key={label} className="relative pl-8">
            <dt className="font-semibold text-blue-strong">
              <Icon
                aria-hidden="true"
                className="absolute top-0.5 left-0 h-5 w-5 text-blue"
              />
              {label}
            </dt>
            <dd className="wrap-anywhere">
              {href ? (
                <a
                  href={href}
                  className="focus-ring -my-2 inline-flex min-h-11 items-center rounded-full hover:text-blue"
                >
                  {value}
                </a>
              ) : (
                value
              )}
            </dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

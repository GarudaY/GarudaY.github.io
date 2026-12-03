import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Mail } from "lucide-react";
import { getCourses, getTeachers } from "@/data/content";
import { isLocale, type Locale } from "@/i18n/config";
import { getPath } from "@/i18n/routing";
import { buildMetadata } from "@/lib/metadata";
import { Breadcrumbs } from "@/components/ui/Breadcrumbs";
import { PageHeader } from "@/components/ui/PageHeader";
import { Section } from "@/components/ui/Section";
import { CourseFilters } from "@/components/courses/CourseFilters";
import { PeopleGrid } from "@/components/content/PeopleGrid";

type PageProps = { params: Promise<{ locale: string }> };

async function resolveLocale(
  params: Promise<{ locale: string }>,
): Promise<Locale> {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  return locale;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const locale = await resolveLocale(params);
  return buildMetadata({
    locale,
    route: "courses",
    title: locale === "uk" ? "Курси" : "Kurse",
    description:
      locale === "uk"
        ? "Каталог мовних, дитячих, культурних та інтеграційних курсів українського Verein."
        : "Katalog von Sprach-, Kinder-, Kultur- und Integrationsangeboten des ukrainischen Vereins.",
  });
}

export default async function CoursesPage({ params }: PageProps) {
  const locale = await resolveLocale(params);
  const [courses, teachers] = await Promise.all([getCourses(), getTeachers()]);

  return (
    <>
      <PageHeader
        spacing="compact"
        eyebrow={locale === "uk" ? "Каталог" : "Katalog"}
        title={
          locale === "uk"
            ? "Курси та регулярні заняття"
            : "Kurse und regelmäßige Angebote"
        }
      >
        <Breadcrumbs
          locale={locale}
          items={[
            { label: locale === "uk" ? "Курси" : "Kurse", route: "courses" },
          ]}
        />
      </PageHeader>
      <Section className="pt-6 sm:pt-8 lg:pt-10">
        <div className="mb-6 flex flex-col gap-2 rounded-[18px] border border-yellow/50 bg-yellow/12 p-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:p-5">
          <div>
            <p className="font-bold text-blue-strong">
              {locale === "uk"
                ? "Запис і запитання про курси"
                : "Anmeldung und Fragen zu Kursen"}
            </p>
            <p className="mt-1 text-sm leading-6 text-ink-muted">
              {locale === "uk"
                ? "Напишіть нам — команда підкаже наявність місць і умови участі."
                : "Schreiben Sie uns – das Team informiert über freie Plätze und Teilnahmebedingungen."}
            </p>
          </div>
          <a
            className="focus-ring inline-flex min-h-11 shrink-0 items-center gap-2 rounded-full font-semibold text-blue hover:text-blue-strong"
            href={`${getPath(locale, "contact")}?topic=course-general`}
          >
            <Mail aria-hidden="true" className="h-4 w-4" />
            {locale === "uk"
              ? "Написати через форму"
              : "Über das Formular schreiben"}
          </a>
        </div>
        <CourseFilters courses={courses} teachers={teachers} locale={locale} />
      </Section>
      <Section className="section-soft pt-10 lg:pt-14">
        <PeopleGrid
          locale={locale}
          people={teachers}
          title={locale === "uk" ? "Викладачі" : "Kursleitungen"}
          description={
            locale === "uk"
              ? "Люди, які ведуть мовні, творчі та освітні заняття SONNENBLUME. Відкрийте картку, щоб прочитати повну розповідь."
              : "Menschen, die die Sprach-, Kreativ- und Bildungsangebote von SONNENBLUME leiten. Öffnen Sie eine Karte, um die vollständige Vorstellung zu lesen."
          }
        />
      </Section>
    </>
  );
}

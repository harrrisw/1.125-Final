/**
 * Calendar integration: a prefilled Google Calendar link. It needs no OAuth,
 * and the person saves the event in their own calendar.
 */

export interface CalendarEvent {
  title: string;
  starts_at: string;
  ends_at: string;
  location?: string;
}

/** 2026-11-21T19:00:00-05:00 -> 20261122T000000Z */
function compactUtc(iso: string): string {
  return new Date(iso)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

export function calendarTemplateUrl(event: CalendarEvent): string {
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: event.title,
    dates: `${compactUtc(event.starts_at)}/${compactUtc(event.ends_at)}`,
  });
  if (event.location) params.set("location", event.location);
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

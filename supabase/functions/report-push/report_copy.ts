export function reportPushCopy(report?: { business_date?: unknown; status?: unknown }) {
  const date = report?.business_date;
  const day = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date + "T00:00:00Z") : null;
  const label = day && Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === date
    ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(day)
    : null;
  const partial = report?.status === "partial";
  return {
    title: (partial ? "Daily report ready with gaps" : "Daily operations report ready") + (label ? " · " + label : ""),
    body: partial
      ? "Some sources returned incomplete data. Open Rotolo for the summary."
      : "Your operations summary is available in Rotolo.",
  };
}

type ReportMetadata = { business_date?: unknown; status?: unknown; report_sections?: unknown };

export function reportPushCopy(report?: ReportMetadata) {
  const date = report?.business_date;
  const day = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date + "T00:00:00Z") : null;
  const label = day && Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === date
    ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(day)
    : null;
  const partial = report?.status === "partial";
  const statuses = Array.isArray(report?.report_sections)
    ? report.report_sections.map(section => section?.status)
    : [];
  const complete = statuses.filter(status => status === "complete").length;
  const gaps = statuses.filter(status => status === "partial" || status === "unavailable").length;
  const hasCoverage = statuses.length > 0 && complete + gaps === statuses.length;
  let body = partial
    ? "Some sources returned incomplete data. Open Rotolo for the summary."
    : "Your operations summary is available in Rotolo.";
  if (hasCoverage && partial && gaps > 0) {
    body = `${complete} of ${statuses.length} report sections are complete. ${gaps} ${gaps === 1 ? "has" : "have"} missing or incomplete data.`;
  } else if (hasCoverage && report?.status === "complete" && gaps === 0) {
    body = complete === 1
      ? "The report section is complete. Your operations summary is ready."
      : `All ${complete} report sections are complete. Your operations summary is ready.`;
  }
  return {
    title: (partial ? "Daily report ready with gaps" : "Daily operations report ready") + (label ? " · " + label : ""),
    body,
  };
}

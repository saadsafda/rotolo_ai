import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { reportPushCopy } from "./report_copy.ts";

Deno.test("report push states why the alert appeared and includes a valid business date", () => {
  assertEquals(reportPushCopy({ business_date: "2026-12-01", status: "complete" }), {
    title: "Daily operations report ready · Dec 1",
    body: "Your operations summary is available in Rotolo.",
  });
  const partial = { business_date: "2026-12-01", status: "partial", text: "private report details" };
  assertEquals(reportPushCopy(partial), {
    title: "Daily report ready with gaps · Dec 1",
    body: "Some sources returned incomplete data. Open Rotolo for the summary.",
  });
});

Deno.test("report push falls back to fixed copy when metadata is missing or invalid", () => {
  const fallback = { title: "Daily operations report ready", body: "Your operations summary is available in Rotolo." };
  assertEquals(reportPushCopy(), fallback);
  assertEquals(reportPushCopy({ business_date: "2026-02-30", status: "unrecognized metadata" }), fallback);
});

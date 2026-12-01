import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { handleReportPush } from "./index.ts";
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

Deno.test("Firebase receives the report date and actual coverage summary in the system notification", async () => {
  const pair = await crypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, hash: "SHA-256", publicExponent: new Uint8Array([1, 0, 1]),
  }, true, ["sign"]);
  const key = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const cfg: Record<string, string> = {
    SUPABASE_URL: "https://db.test", SUPABASE_SERVICE_ROLE_KEY: "test-service-role",
    ROTOLO_FCM_SERVICE_ACCOUNT: JSON.stringify({
      project_id: "rotolo-operations", client_email: "firebase@example.test", private_key: btoa(String.fromCharCode(...key)),
    }),
  };
  const report_id = "11111111-1111-4111-8111-111111111111";
  const request = new Request("https://fn.test/report-push", {
    method: "POST", headers: { "x-ingest-secret": "test".repeat(12) }, body: JSON.stringify({ report_id }),
  });
  let payload: unknown;
  const http = ((input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/n8n_claim_report_push")) return Promise.resolve(Response.json([{ token: "test-device" }]));
    if (url.pathname.endsWith("/rest/v1/reports")) {
      assertEquals(url.searchParams.get("select"), "business_date,status,report_sections(status)");
      assertEquals(url.searchParams.get("id"), "eq." + report_id);
      return Promise.resolve(Response.json([{
        business_date: "2026-12-01", status: "partial",
        report_sections: [{ status: "complete" }, { status: "complete" }, { status: "partial", payload: "private details" }],
      }]));
    }
    if (url.hostname === "oauth2.googleapis.com") return Promise.resolve(Response.json({ access_token: "test-token" }));
    assertEquals(url.href, "https://fcm.googleapis.com/v1/projects/rotolo-operations/messages:send");
    payload = JSON.parse(String(init?.body));
    return Promise.resolve(Response.json({ name: "test" }));
  }) as typeof fetch;
  const result = await handleReportPush(request, { get: name => cfg[name] }, http);
  assertEquals(result.status, 200);
  assertEquals(payload, { message: {
    token: "test-device",
    notification: { title: "Daily report ready with gaps · Dec 1", body: "2 of 3 report sections are complete. 1 has missing or incomplete data." },
    data: { type: "report_ready", report_id },
  } });
  assertEquals(reportPushCopy({ status: "complete", report_sections: [{ status: "complete" }, { status: "complete" }] }).body,
    "All 2 report sections are complete. Your operations summary is ready.");
});

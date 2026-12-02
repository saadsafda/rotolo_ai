// deno test supabase/functions/ask-portfolio/index.test.ts --allow-read
// Full request flow with Supabase and OpenAI replaced by in-memory responses.
// deno-lint-ignore-file no-explicit-any
import { handle } from "./index.ts";

const fixture = JSON.parse(await Deno.readTextFile(new URL("../../../assets/fixtures/synthetic_reports.json", import.meta.url))).reports[0];
const report = { id: "r1", business_date: fixture.business_date, generated_at: fixture.generated_at, data_mode: "live", status: fixture.status,
  report_sections: fixture.sections };

function assert(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg); }
const env = (extra: Record<string, string> = {}) => ({ get: (k: string) => ({ SUPABASE_URL: "https://db.test", SUPABASE_ANON_KEY: "pk", OPENAI_API_KEY: "sk", ...extra } as any)[k] });
const ask = (text: string, auth = "Bearer user-jwt") =>
  new Request("https://fn.test/ask-portfolio", { method: "POST", headers: { authorization: auth, "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", text }] }) });

/// Capture the model request and all caller-scoped reads.
function fakeHttp(openaiSteps: any[], seen: { openai: any[]; restAuth: string[] }, opts: { authOk?: boolean; sections?: any[]; history?: any[]; historyQueries?: string[]; reportId?: string; replyReports?: any[] } = {}) {
  let step = 0;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.endsWith("/auth/v1/user")) return new Response("{}", { status: opts.authOk === false ? 401 : 200 });
    if (url.startsWith("https://db.test/rest/v1/")) {
      seen.restAuth.push(headers.get("authorization") ?? "");
      const path = url.slice("https://db.test/rest/v1/".length);
      if (path.startsWith("profiles")) return Response.json([{ id: "u1", active: true }]);
      if (path.startsWith("reports")) {
        const params = new URL(url).searchParams;
        assert(params.get("data_mode") === "eq.live", "signed-in assistant must only query live reports");
        if (params.get("report_sections.source") === "eq.time_doctor") {
          opts.historyQueries?.push(params.get("report_sections.payload->>work_date") ?? "");
          assert(params.get("report_sections.data_mode") === "eq.live", "only live Time Doctor sections");
          return Response.json(opts.history ?? []);
        }
        if (params.has("id")) return Response.json((opts.replyReports ?? []).filter(r => params.get("id") === "eq." + r.id));
        return Response.json([{ ...report, id: opts.reportId ?? report.id, report_sections: opts.sections ?? report.report_sections }]);
      }
      return Response.json([]);
    }
    if (url === "https://api.openai.com/v1/chat/completions") {
      seen.openai.push(JSON.parse(String(init?.body)));
      return Response.json({ choices: [{ message: openaiSteps[step++] }] });
    }
    throw new Error("unexpected " + url);
  }) as typeof fetch;
}
const call = (name: string, args: unknown = {}) => ({ role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] });

Deno.test("attorney replies list verified senders and dates, and follow-ups keep the original report", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const originalId = "00000000-0000-4000-8000-000000000001";
  const sections = [
    { source: "fub_deals", status: "complete", payload: { deals: [
      { deal_id: 11, property: "Oak Street" }, { deal_id: 12, property: "Pine Road" },
    ] } },
    { source: "email_evidence", status: "complete", payload: { mailbox_verified: true, deal_status: [
      { deal_id: 11, status: "ATTORNEY_REPLY_VERIFIED", verified_reply_message_id: "old" },
      { deal_id: 12, status: "ATTORNEY_REPLY_VERIFIED", verified_reply_message_id: "recent" },
    ], items: [
      { message_id: "old", deal_id: 11, mapping: "UNIQUE_PROPERTY_DEAL", kind: "ATTORNEY_MESSAGE", from: "older@example.test", date: "2026-11-15T22:00:00Z",
        excerpt: "Hi team,\nCould we reschedule the inspection for Tuesday?\n\n[image: fixture-logo]\nRegards,\nAttorney" },
      { message_id: "recent", deal_id: 12, mapping: "UNIQUE_PROPERTY_DEAL", kind: "ATTORNEY_MESSAGE", from: "recent@example.test", date: "2026-11-28T02:00:00Z",
        excerpt: "[image: fixture-logo]" },
      { message_id: "unverified", deal_id: 11, mapping: "UNIQUE_PROPERTY_DEAL", kind: "ATTORNEY_MESSAGE", from: "unverified@example.test", date: "2026-11-30T23:00:00Z" },
    ] } },
  ];
  const question = "Which attorneys replied in the last 90 days?";
  const first = await (await handle(ask(question), env(), fakeHttp([], seen, { sections, reportId: originalId }))).json();
  assert(first.blocks[0].items.length === 2, "only verified replies are shown");
  assert(first.blocks[0].items[0].title === "Pine Road" && first.blocks[0].items[0].subtitle === "recent@example.test" &&
    first.blocks[0].items[0].trailing === "Nov 27, 2026", "newest reply shows the deal, sender and date in the business timezone");
  assert(first.context_tools[0].reportId === originalId, "the reply lookup remembers its report");
  const followUp = () => new Request("https://fn.test/ask-portfolio", {
    method: "POST", headers: { authorization: "Bearer user-jwt" }, body: JSON.stringify({ messages: [
      { role: "user", text: question }, { role: "assistant", text: first.answer, context_tools: first.context_tools },
      { role: "user", text: "For the deal with the most recent of those replies, who was it and when did they respond?" },
    ] }),
  });
  const pinned = { ...report, id: originalId, report_sections: sections };
  const second = await (await handle(followUp(), env(), fakeHttp([], seen, { sections: [], replyReports: [pinned] }))).json();
  assert(second.answer === "recent@example.test replied about Pine Road on Nov 27, 2026.", "follow-up selects the reply from the original report");
  assert(second.blocks[0].items.length === 1 && second.context_tools[0].reportId === originalId, "only the requested deal is shown");
  const denied = await (await handle(followUp(), env(), fakeHttp([], seen, { sections, replyReports: [] }))).json();
  assert(denied.blocks.length === 0 && denied.answer.includes("not available"), "an unreadable historical report does not fall back to a different report");

  const askSummary = (context: any[], incoming = "what did he say in that reply?") => new Request("https://fn.test/ask-portfolio", {
    method: "POST", headers: { authorization: "Bearer user-jwt" }, body: JSON.stringify({ messages: [
      { role: "user", text: "what about the other deal?" },
      { role: "assistant", text: "The selected attorney reply details", context_tools: context },
      { role: "user", text: incoming },
    ] }),
  });
  const historical = fakeHttp([], seen, { sections: [], replyReports: [pinned] });
  const previousLookup = { ...second.context_tools[0], args: { mode: "verified_replies", position: "2" } };
  const summary = await (await handle(askSummary([previousLookup]), env(), historical)).json();
  assert(summary.answer === "The attorney asked, “Could we reschedule the inspection for Tuesday?”", "recovers and summarizes the selected message across a report refresh");
  assert(summary.blocks.length === 0 && summary.sources.every((source: any) => !source.route), "summary appears directly in the chat without a report link");
  assert(summary.context_tools[0].args.position === "2" && summary.context_tools[0].reportId === originalId, "summary keeps the selected message context");
  const missing = await (await handle(askSummary(second.context_tools), env(), historical)).json();
  assert(missing.answer.includes("no readable text"), "a reply with only an image cannot yield a summary");
  const ambiguous = await (await handle(askSummary(first.context_tools), env(), historical)).json();
  assert(ambiguous.answer.startsWith("Which deal’s reply"), "multiple replies require the user to choose");
  const dateOnly = await (await handle(askSummary(summary.context_tools, "when did they respond?"), env(), historical)).json();
  assert(dateOnly.answer === "older@example.test replied about Oak Street on Nov 15, 2026.", "later metadata question does not inherit the summary request");
  assert(seen.restAuth.every(header => header === "Bearer user-jwt"), "historical lookups use the caller’s credentials");
  assert(seen.openai.length === 0, "plain-English reply details and summaries are handled locally");
});

function afterTimeDoctor(text: string) {
  return new Request("https://fn.test/ask-portfolio", {
    method: "POST", headers: { authorization: "Bearer user-jwt", "content-type": "application/json" },
    body: JSON.stringify({ messages: [
      { role: "user", text: "Show team hours" },
      { role: "assistant", text: "Time Doctor recorded 8 hours." },
      { role: "user", text },
    ] }),
  });
}

Deno.test("all cancellation leads from FUB return only cancelled deals, even after Time Doctor", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const section = report.report_sections.find((s: any) => s.source === "fub_deals");
  const cancelled = section.payload.deals.find((d: any) => d.classification === "cancelled");
  const deals = [
    ...section.payload.deals.filter((d: any) => d.classification !== "cancelled"),
    ...Array.from({ length: 17 }, (_, i) => ({ ...cancelled, deal_id: 100 + i, property: "Test cancelled deal " + i })),
  ];
  const sections = report.report_sections.map((s: any) => s === section ? { ...s, payload: { ...s.payload, deals } } : s);
  const response = await handle(afterTimeDoctor("give me all cancellation lead from fub"), env(), fakeHttp([
    call("get_team_hours"),
  ], seen, { sections }));
  const body = await response.json();
  assert(body.answer.includes("17 deals marked cancelled"), "plain-English answer gives the cancellation count");
  assert(body.blocks[0].items.length === 17, "all matches are returned, including those beyond the usual list limit");
  assert(body.blocks[0].items.every((item: any) => item.title.startsWith("Test cancelled deal")), "only cancelled deals");
  assert(body.sources.length === 1 && body.sources[0].kind === "deal", "no Time Doctor data");
  assert(seen.openai.length === 0, "unambiguous cancellation lookup skips model routing");
});

Deno.test("new source excludes prior questions and unrelated model tool calls", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const calls = [...call("get_team_hours").tool_calls, ...call("list_deals", { filter: "open" }).tool_calls];
  const body = await (await handle(
    afterTimeDoctor("Could you check cancellation deals recorded in FUB?"),
    env(), fakeHttp([{ tool_calls: calls }], seen),
  )).json();
  assert(body.answer.includes("deal marked cancelled"), "uses the requested cancellation filter");
  assert(body.sources.length === 1 && body.sources[0].kind === "deal", "ignores Time Doctor tool call");
  assert(seen.openai[0].messages.filter((m: any) => m.role === "user").length === 1, "standalone FUB query has no previous turns");
});

Deno.test("cancelled lookup respects restricted and empty FUB sections", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const fub = report.report_sections.find((s: any) => s.source === "fub_deals");
  const empty = { ...fub, payload: { ...fub.payload, deals: fub.payload.deals.filter((d: any) => d.classification !== "cancelled") } };
  const noAccess = await (await handle(ask("Show canceled deals"), env(), fakeHttp([], seen, { sections: [] }))).json();
  const zero = await (await handle(ask("Show canceled deals"), env(), fakeHttp([], seen, { sections: [empty] }))).json();
  assert(noAccess.answer.includes("not available") && noAccess.blocks.length === 0, "restricted data is not treated as zero");
  assert(zero.answer.includes("no deals marked cancelled") && zero.sources[0].kind === "deal", "zero in a visible report has a clear answer");
});

Deno.test("a vague follow-up asks for a person rather than repeating the team total", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const body = await (await handle(afterTimeDoctor("What about him?"), env(), fakeHttp([call("get_team_hours")], seen))).json();
  assert(body.answer === "Who do you mean? Please give me their name." && body.blocks.length === 0, "clarification without irrelevant hours");
});

Deno.test("saved lookup criteria resolve a follow-up without sending saved answers to the model", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const http = fakeHttp([call("get_team_hours", { user: "Alpha" })], seen);
  const askWithHistory = (messages: unknown[]) => new Request("https://fn.test/ask-portfolio", {
    method: "POST", headers: { authorization: "Bearer user-jwt" }, body: JSON.stringify({ messages }),
  });
  const original = await (await handle(ask("Give me all cancellation leads from FUB"), env(), http)).json();
  const turns = [
    { role: "user", text: "Give me all cancellation leads from FUB" },
    { role: "assistant", text: "Private reply with a property address", context_tools: original.context_tools },
  ];
  const count = await (await handle(askWithHistory([...turns, { role: "user", text: "How many of those?" }]), env(), http)).json();
  assert(count.answer === original.answer && count.sources[0].kind === "deal", "follow-up reuses the saved cancellation lookup");
  const newQuestion = await (await handle(askWithHistory([...turns, { role: "user", text: "And what about Alpha's Time Doctor hours?" }]), env(), http)).json();
  assert(newQuestion.sources[0].kind === "time", "explicit new source takes priority over saved history");
  assert(!JSON.stringify(seen.openai).includes("Private reply"), "old answer content is never sent to OpenAI");
  assert(!JSON.stringify(seen.openai).includes("cancellation leads from FUB"), "irrelevant prior question is omitted");
});

Deno.test("named follow-up carries forward the topic and prefers the new person", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const http = fakeHttp([{ tool_calls: [...call("get_team_hours", { user: "Bravo" }).tool_calls, ...call("list_deals").tool_calls] }], seen);
  const request = new Request("https://fn.test/ask-portfolio", {
    method: "POST", headers: { authorization: "Bearer user-jwt" },
    body: JSON.stringify({ messages: [
      { role: "user", text: "How many hours did Alpha track?" },
      { role: "assistant", text: "Previously displayed private hours", context_tools: [{ name: "get_team_hours", args: { user: "Alpha" } }] },
      { role: "user", text: "And what about Bravo?" },
    ] }),
  });
  const body = await (await handle(request, env(), http)).json();
  assert(body.answer.includes("Bravo") && !body.answer.includes("Alpha"), "new person replaces previous person");
  assert(body.sources.length === 1 && body.sources[0].kind === "time", "the follow-up stays in Time Doctor");
  assert(JSON.stringify(seen.openai).includes("prior_lookup_criteria") && !JSON.stringify(seen.openai).includes("Previously displayed private hours"), "only earlier question and lookup are forwarded");
});

Deno.test("grounded answer: tool cards, sources, user-scoped reads", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const res = await handle(ask("Which tenants are late on rent?"), env(), fakeHttp([
    call("get_overdue_rent"),
    { role: "assistant", content: "Three leases are past due, totalling **$3,125.50**." },
  ], seen));
  assert(res.status === 200, "status " + res.status);
  const body = await res.json();
  assert(body.answer.includes("$3,125.50"), "answer kept");
  assert(body.blocks[0].type === "metric" && body.blocks[0].value === "$3,125.50", "metric from tool");
  assert(body.sources[0].kind === "ledger", "source");
  assert(body.data_mode === "live", "data mode passed through");
  assert(seen.restAuth.every((a) => a === "Bearer user-jwt"), "every read uses the caller's JWT (RLS)");
  assert(seen.openai.length === 1, "the model only selects tools");
  const transmitted = JSON.stringify(seen.openai);
  assert(!transmitted.includes("$3,125.50") && !transmitted.includes("Tenant Bravo"), "retrieved figures and names stay in Supabase");
});

Deno.test("model copy is ignored, exact figures and cards come from the report", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const res = await handle(ask("How much is late?"), env(), fakeHttp([
    call("get_overdue_rent"),
    { role: "assistant", content: "Roughly $3,100 is late." },
  ], seen));
  const body = await res.json();
  assert(body.answer.includes("$3,125.50") && !body.answer.includes("$3,100"), "only verified figures are used");
  assert(body.blocks.length > 0, "cards kept");
});

Deno.test("no session → 401; no OpenAI key → 503 assistant_not_configured", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const r1 = await handle(ask("hi", ""), env(), fakeHttp([], seen));
  assert(r1.status === 401, "missing bearer");
  const r2 = await handle(ask("hi"), env(), fakeHttp([], seen, { authOk: false }));
  assert(r2.status === 401, "bad jwt");
  const r3 = await handle(ask("hi"), env({ OPENAI_API_KEY: "" }), fakeHttp([], seen));
  assert(r3.status === 503 && (await r3.json()).error === "assistant_not_configured", "no key");
  assert(seen.openai.length === 0, "OpenAI never called");
});

Deno.test("staff (deals only): rent tool reports unavailable, no rent cards", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const res = await handle(ask("Who is late on rent?"), env(), fakeHttp([
    call("get_overdue_rent"),
    { role: "assistant", content: "Rent data isn't available for your role." },
  ], seen, { sections: report.report_sections.filter((s: any) => s.source === "fub_deals") }));
  const body = await res.json();
  assert(body.blocks.length === 0, "no rent cards for staff");
  assert(body.answer.includes("not available"), "assistant tells the user the data is unavailable");
});

Deno.test("the latest question gets a distinct result even without a model tool call", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const http = fakeHttp([{ role: "assistant", content: "No tool" }, { role: "assistant", content: "No tool" }], seen);
  const rent = await (await handle(ask("Who is behind on rent?"), env(), http)).json();
  const followUp = new Request("https://fn.test/ask-portfolio", {
    method: "POST",
    headers: { authorization: "Bearer user-jwt" },
    body: JSON.stringify({ messages: [
      { role: "user", text: "Who is behind on rent?" },
      { role: "assistant", text: rent.answer },
      { role: "user", text: "Show open deals" },
    ] }),
  });
  const deals = await (await handle(followUp, env(), http)).json();
  assert(rent.answer.includes("$3,125.50"), "rent figures available without a model tool call");
  assert(deals.answer.includes("Open deals") && !deals.answer.includes("$3,125.50"), "new topic answered independently");
  assert(!JSON.stringify(seen.openai).includes("$3,125.50"), "prior private replies stay in Supabase");
  assert(seen.openai[1].messages.at(-1).content === "Show open deals", "latest question sent last");
});

Deno.test("Gmail coverage and a missing staff member get distinct, scoped answers", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const http = fakeHttp([call("get_email_evidence"), call("get_team_hours", { user: "Charlie" })], seen);
  const gmail = await (await handle(ask("How complete is Gmail?"), env(), http)).json();
  const time = await (await handle(ask("How many hours did Charlie track?"), env(), http)).json();
  assert(gmail.sources[0].kind === "email" && gmail.answer.includes("more results"), "partial Gmail coverage is explicit");
  assert(time.sources[0].kind === "time" && time.answer.includes("didn’t return tracked hours"), "named missing staff does not get the team total");
});

const historyRequest = (messages: unknown[]) => new Request("https://fn.test/ask-portfolio", {
  method: "POST", headers: { authorization: "Bearer user-jwt" }, body: JSON.stringify({ messages }),
});

const translation = (...translations: string[]) => ({ content: JSON.stringify({ translations }) });

Deno.test("Spanish answer and count-only follow-up keep the verified FUB count private", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const first = "La cuenta verificada de Follow Up Boss es {{slot_0}}.";
  const section = report.report_sections.find((s: any) => s.source === "fub_deals");
  const cancelled = section.payload.deals.find((d: any) => d.classification === "cancelled");
  const sections = [{ ...section, payload: { deals: [{ ...cancelled, property: "Private record" }, cancelled] } }];
  const http = fakeHttp([call("list_deals", { filter: "open" }), translation(first), translation("Hay {{slot_0}} negocios cancelados.")], seen, { sections });
  const question = "Total de negocios cancelados en FUB";
  const original = await (await handle(ask(question), env(), http)).json();
  const body = await (await handle(historyRequest([
    { role: "user", text: question },
    { role: "assistant", text: original.answer, context_tools: original.context_tools },
    { role: "user", text: "Solo el total" },
  ]), env(), http)).json();
  assert(original.answer === "La cuenta verificada de Follow Up Boss es 2.", "translated original with numeric value restored");
  assert(body.answer === "Hay 2 negocios cancelados." && !body.blocks.length, "Spanish follow-up carries the cancellation filter and gives just the count");
  const translatedInput = JSON.stringify(seen.openai[1]);
  assert(!translatedInput.includes("Private record") && !translatedInput.includes("2 deals"), "translation receives templates without report values");
});

Deno.test("a fresh chat asks what to count in the language requested", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const body = await (await handle(ask("Solo el total"), env(), fakeHttp([
    translation("¿Qué registros quieres que cuente?"),
  ], seen))).json();
  assert(body.answer === "¿Qué registros quieres que cuente?" && body.context_tools.length === 0, "no inherited topic or generic help");
});

Deno.test("a clarification can be answered with just the missing detail", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const http = fakeHttp([
    call("clarify_request", { question: "Which staff member’s hours would you like to see?" }),
    call("get_team_hours", { user: "Alpha" }),
  ], seen);
  const question = "Can you tell me how long that person worked?";
  const first = await (await handle(ask(question), env(), http)).json();
  const next = await (await handle(historyRequest([
    { role: "user", text: question },
    { role: "assistant", text: first.answer, context_tools: first.context_tools },
    { role: "user", text: "Alpha" },
  ]), env(), http)).json();
  assert(first.answer.startsWith("Which staff member"), "specific clarification");
  assert(next.answer.includes("Alpha") && next.sources[0].kind === "time", "short answer continues the topic");
  assert(JSON.stringify(seen.openai[1]).includes(question), "original question is available to resolve the short answer");
  assert(JSON.stringify(seen.openai[1]).includes(first.answer), "the router sees the pending question the user answered");
});

Deno.test("an explicit reply language protects computed numbers and does not expose record data", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const http = fakeHttp([call("list_tasks", { filter: "overdue" }),
    translation("مرمت کے {{slot_0}} کام مقررہ وقت سے گزر چکے ہیں۔")], seen);
  const body = await (await handle(ask("How many DoorLoop maintenance tasks are overdue? Answer in Urdu."), env(), http)).json();
  assert(body.answer.includes("مرمت کے 2 کام"), "translated in Urdu");
  assert(!JSON.stringify(seen.openai[1]).includes("tasks · 2"), "translation has no computed value");
  const invalid = await (await handle(ask("Overdue tasks in DoorLoop. Answer in Urdu."), env(),
    fakeHttp([call("list_tasks", { filter: "overdue" }), translation("مرمت 99")], seen))).json();
  assert(invalid.answer.includes("· 2") && !invalid.answer.includes("99"), "bad translation cannot replace the actual count");
});

const timeSnapshot = (workDate: string, hours: number) => {
  const time = report.report_sections.find((s: any) => s.source === "time_doctor");
  return { id: "history-" + workDate, report_sections: [{ ...time, status: "complete",
    payload: { work_date: workDate, scope: { intended: [{ name: "Alpha" }] },
      users: [{ name: "Alpha", tracked_sec: hours * 3600 }], team_total: { tracked_sec: hours * 3600 } },
  }] };
};

Deno.test("historical date takes priority over latest report and any wrong date proposed by the model", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const historyQueries: string[] = [];
  const http = fakeHttp([call("get_team_hours", { date: "2025-11-02" })], seen, {
    history: [timeSnapshot("2025-11-02", 55), timeSnapshot("2025-11-01", 7)], historyQueries,
  });
  const body = await (await handle(ask("How many hours did the team work in Time Doctor on November 1, 2025?"), env(), http)).json();
  assert(body.answer.includes("7.0 hours for the team on 2025-11-01") && !body.answer.includes("55"), "the exact work date wins");
  assert(historyQueries.length === 1 && historyQueries[0] === "in.(2025-11-01)", "database reads only the requested date");
  assert(body.sources[0].route === "/reports/history-2025-11-01", "source points to historical report");
  assert(seen.restAuth.every(auth => auth === "Bearer user-jwt"), "historical lookup respects caller permissions");
});

Deno.test("a missing date is unavailable and a range counts only dates with confirmed totals", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const http = fakeHttp([call("get_team_hours"), call("get_team_hours", { date: "2025-11-01", through: "2025-11-03" })], seen, {
    history: [timeSnapshot("2025-11-03", 6), timeSnapshot("2025-11-01", 0)],
  });
  const missing = await (await handle(ask("How many hours did the team work in Time Doctor on 2025-11-02?"), env(), http)).json();
  const range = await (await handle(ask("Show Time Doctor team hours from 2025-11-01 to 2025-11-03."), env(), http)).json();
  assert(missing.answer.includes("no saved Time Doctor report available for 2025-11-02") && !missing.blocks.length, "does not pass off current hours or a zero");
  assert(range.answer.includes("6.0 team hours") && range.answer.includes("2 of 3 days"), "confirmed zeros are counted, missing days are explicit");
  assert(range.blocks[0].items[1].trailing === "Unavailable", "day-level coverage identifies the gap");
});

Deno.test("changing the staff name in a Time Doctor follow-up preserves the saved work date", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const http = fakeHttp([call("get_team_hours", { user: "Alpha" })], seen, { history: [timeSnapshot("2025-11-01", 7)] });
  const body = await (await handle(historyRequest([
    { role: "user", text: "Time Doctor team hours on 2025-11-01" },
    { role: "assistant", text: "Reply", context_tools: [{ name: "get_team_hours", args: { date: "2025-11-01" } }] },
    { role: "user", text: "And what about Alpha?" },
  ]), env(), http)).json();
  assert(body.answer.includes("Alpha tracked 7.0 h on 2025-11-01"), "subject changes while work date stays in scope");
});

Deno.test("reply language is part of the lookup, with a safe maintenance fallback if routing stalls", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const body = await (await handle(ask("How many overdue maintenance tasks are in DoorLoop? Answer in Urdu."), env(),
    fakeHttp([{ content: null }, translation("مرمت کے {{slot_0}} کام تاخیر کا شکار ہیں۔")], seen))).json();
  assert(body.answer.includes("مرمت کے 2 کام") && body.sources[0].kind === "tasks", "language change keeps the requested lookup");
  const tasks = seen.openai[0].tools.find((item: any) => item.function.name === "list_tasks");
  assert(tasks.function.parameters.properties.reply_language, "one data tool call also carries the requested language");
});

Deno.test("ambiguous numeric Time Doctor date is clarified before querying hours", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const body = await (await handle(ask("How many hours did the team work in Time Doctor on 03/04/2025?"), env(),
    fakeHttp([], seen))).json();
  assert(body.answer.startsWith("Which date did you mean") && !body.context_tools.length, "no unsupported date guess or latest result");
});

Deno.test("native-script Time Doctor question with reply language uses exact dates", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const body = await (await handle(ask("2026-11-24 کو Time Doctor میں ٹیم نے کتنے گھنٹے کام کیا؟"), env(), fakeHttp([
    call("get_team_hours", { reply_language: "ur", date: "2026-11-25" }),
    translation("Time Doctor کے مطابق ٹیم نے {{slot_1}} کو {{slot_0}} گھنٹے کام کیا۔"),
  ], seen, { history: [timeSnapshot("2026-11-24", 7)] }))).json();
  assert(body.answer.includes("2026-11-24 کو 7.0 گھنٹے") && body.context_tools[0].args.date === "2026-11-24", "Urdu keeps the exact work date and verified hours");
});

Deno.test("Time Doctor details distinguish idle sites from tracked hours in DoorLoop", async () => {
  const snapshot = timeSnapshot("2026-11-25", 8);
  const time = snapshot.report_sections[0];
  time.payload.users = [{ user_id: "mary", name: "Mary Dalipe", tracked_sec: 28_800, idle_sec: 450 }];
  time.payload.web_app_usage = [{
    user_id: "mary", status: "complete", rows: [
      { name: "example.com", tracked_sec: 3000, active_sec: 2700, idle_sec: 300 },
      { name: "app.doorloop.com", tracked_sec: 58, active_sec: 29, idle_sec: 29 },
      { name: "notdoorloop.com", tracked_sec: 509, active_sec: 504, idle_sec: 5 },
    ],
  }];
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const http = fakeHttp([call("get_team_hours", { user: "Mary" }), call("get_team_hours")], seen, {
    sections: [time], history: [snapshot],
  });
  const base = "How many hours did Marry work in DoorLoop on 2026-11-25?";
  const first = await (await handle(ask(base), env(), http)).json();
  const second = await (await handle(historyRequest([
    { role: "user", text: base },
    { role: "assistant", text: first.answer, context_tools: first.context_tools },
    { role: "user", text: "Where was she during that idel time?" },
  ]), env(), http)).json();
  assert(first.answer.includes("58 s") && first.answer.includes("29 s of active time"), "DoorLoop activity is sourced from its domain only");
  assert(first.blocks[0].items.length === 1 && first.sources[0].kind === "time", "website activity stays in Time Doctor");
  assert(second.answer.includes("example.com") && second.answer.includes("5 min") && second.answer.includes("2026-11-25"),
    "idle follow-up uses original staff and date");
  assert(second.answer.includes("exact idle timestamps"), "does not infer an idle timestamp or physical location");
});

Deno.test("Mary's idle, active and productivity follow-ups use the same work date and the requested measurement", async () => {
  const workDate = "2026-11-30";
  const snapshot = timeSnapshot(workDate, 7);
  const time = snapshot.report_sections[0];
  time.payload.users = [{ user_id: "mary", name: "Mary Dalipe", tracked_sec: 25_560, active_sec: 9846, idle_sec: 15_714 }];
  time.payload.web_app_usage = [{ user_id: "mary", status: "partial", rows: [
    { name: "most-tracked.test", tracked_sec: 6000, active_sec: 300, idle_sec: 5700 },
    { name: "most-active.test", tracked_sec: 3000, active_sec: 2850, idle_sec: 150 },
    { name: "active-not-returned.test", tracked_sec: 8000, active_sec: null, idle_sec: null },
  ] }];
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const http = fakeHttp([], seen, { sections: [time], history: [snapshot] });
  const messages: unknown[] = [];
  async function turn(text: string) {
    messages.push({ role: "user", text });
    const result = await (await handle(historyRequest(messages), env(), http)).json();
    messages.push({ role: "assistant", text: result.answer, context_tools: result.context_tools });
    assert(result.context_tools[0]?.args.date === workDate, "retains the selected work date");
    return result;
  }
  const hours = await turn("how many hours marry spend on 2026-11-30");
  assert(hours.answer.includes("Mary Dalipe tracked 7.1 h"), "the directory resolves the spelling without a question");
  const idle = await turn("where she spent the idel time ?");
  assert(idle.blocks[0].items[0].title === "most-tracked.test", "ranks idle seconds");
  const active = await turn("active time ?");
  assert(active.answer.includes("2 h 44 min 6 s of active computer time"), "reads the active total");
  const sites = await turn("where she spent active time");
  assert(sites.answer.includes("most-active.test") && sites.answer.includes("47 min 30 s"), "ranks active seconds");
  assert(sites.answer.includes("incomplete") && sites.blocks[0].items.length === 2, "missing active values do not become zeros or tracked time");
  const productivity = await turn("did she work productively?");
  assert(productivity.answer.includes("Assessing productivity requires evidence") && productivity.answer.includes("2 h 44 min 6 s"),
    "answers the question and gives the amount of recorded activity");
  assert(!seen.openai.length, "common follow-ups are resolved from structured context");
});

Deno.test("the team hours shortcut uses the latest report directly", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const result = await (await handle(ask("Show team hours"), env(), fakeHttp([], seen))).json();
  assert(result.answer.includes("hours for the team") && result.sources[0].kind === "time", "uses the latest team total");
  assert(!seen.openai.length, "does not ask the user to choose a date or a metric");
});

Deno.test("a person and date answer the pending idle-site question without asking for the metric again", async () => {
  const snapshot = timeSnapshot("2026-11-25", 8);
  const time = snapshot.report_sections[0];
  time.payload.users = [{ user_id: "mary", name: "Mary Dalipe", tracked_sec: 28_800 }];
  time.payload.web_app_usage = [{ user_id: "mary", status: "complete", rows: [
    { name: "example.com", tracked_sec: 3000, active_sec: 2700, idle_sec: 300 },
  ] }];
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const initial = "which site idel time track?";
  const question = "Which team member and date or date range should I check for idle time by site?";
  const http = fakeHttp([call("clarify_request", { question })], seen, { sections: [time], history: [snapshot] });
  const first = await (await handle(ask(initial), env(), http)).json();
  assert(first.answer === question, "asks for the missing details");
  const history = [
    { role: "user", text: initial },
    { role: "assistant", text: first.answer, context_tools: first.context_tools },
  ];
  for (const text of ["Mary, November 25, 2026.", "Mary on 2026-11-25", "Mary Dalipe 2026-11-25"]) {
    const next = await (await handle(historyRequest([...history, { role: "user", text }]), env(), http)).json();
    assert(next.answer.includes("Mary Dalipe") && next.answer.includes("2026-11-25") && next.answer.includes("example.com"),
      "returns the requested person's site totals for the date");
    assert(next.context_tools[0].args.metric === "idle_by_app", "retains the original metric");
  }
  const switched = await (await handle(historyRequest([
    ...history, { role: "user", text: "Show open deals" },
  ]), env(), http)).json();
  assert(switched.context_tools[0].name === "list_deals", "a new topic is handled independently");
  assert(seen.openai.length === 2, "the detail-only replies do not need model routing");
});

Deno.test("Tiller is hidden and unreadable for an account without the configured identity", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const http = fakeHttp([], seen);
  const config = env({ TILLER_ASSISTANT_USER_ID: "authorized-user", TILLER_SHEET_ID: "private-sheet", TILLER_GOOGLE_SERVICE_ACCOUNT: "private-credential" });
  const result = await (await handle(ask("Show my Tiller balances"), config, http)).json();
  assert(result.answer === "Tiller is unavailable for this account." && result.blocks.length === 0, "no financial data is read");
  const statusRequest = () => new Request("https://fn.test/ask-portfolio", {
    method: "POST", headers: { authorization: "Bearer user-jwt" }, body: JSON.stringify({ action: "tiller_status" }),
  });
  const status = await (await handle(statusRequest(), config, http)).json();
  assert(status.status === "restricted" && status.last_data_date === null, "status returns no feed details to another user");
  const unconfigured = await (await handle(statusRequest(), env({ OPENAI_API_KEY: "" }), http)).json();
  assert(unconfigured.status === "not_configured", "the status check does not need OpenAI");
  assert(seen.openai.length === 0, "neither Tiller configuration nor financial data is forwarded");
});

const emailSnapshotId = "7fa453a1-7b31-4996-b865-e89abcda9377";
const replacementReportId = "9b3052d1-de11-4b13-bad0-df09b3107578";
const semanticDealSection = { source: "fub_deals", status: "complete", payload: { deals: [
  { deal_id: 11, property: "17 Maple Lane", classification: "closed_by_system_flag", stage: "Closed", stage_entered_at: "2026-11-14T18:30:00Z" },
  { deal_id: 12, property: "22 Elm Avenue", classification: "closed_by_system_flag", stage: "Closed", stage_entered_at: "2026-10-15T18:30:00Z" },
] } };
const emailRecord = (id: string, deal_id: number, date: string, subject: string, excerpt: string) => ({
  message_id: id, deal_id, date, subject, excerpt, from: "Counsel <counsel@example.test>",
  mapping: "UNIQUE_PROPERTY_DEAL", kind: "ATTORNEY_MESSAGE",
});
const semanticEmailSection = { source: "email_evidence", status: "complete", payload: { mailbox_verified: true, items: [
  emailRecord("m-delay", 11, "2026-11-20T15:00:00Z", "Re: 17 Maple Lane", "We may need to push signing to next week. The bank hasn't sent the release."),
  emailRecord("m-insurance", 11, "2026-11-22T15:00:00Z", "Re: policy information", "Please send the insurance declaration."),
  emailRecord("m-elm", 12, "2026-10-20T15:00:00Z", "Re: 22 Elm Avenue", "We may need to push signing to next week."),
] } };
const fakeEmbedding = (inputs: string[]) => (text: string) => {
  inputs.push(text);
  return Promise.resolve(Float32Array.from(/possible delay|push signing/i.test(text) ? [1, 0] : [0, 1]));
};

Deno.test("semantic Gmail ranks by meaning within the date and deal filters, then reads the original email in follow-ups", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const inputs: string[] = [];
  const sections = [semanticEmailSection, semanticDealSection];
  const original = fakeHttp([call("get_email_evidence", { mode: "semantic", topic: "possible delay", query: "17 Maple Lane" })], seen,
    { sections, reportId: emailSnapshotId });
  const question = "Which attorney email about 17 Maple Lane hinted that we might close late in November 2026?";
  const first = await (await handle(ask(question), env(), original, fakeEmbedding(inputs))).json();
  assert(first.answer.includes("17 Maple Lane") && first.answer.includes("Nov 20, 2026"), "metadata is read from the matched message");
  assert(first.blocks[0].items.length === 1 && first.context_tools[0].messageIds[0] === "m-delay", "returns the ranked match and saves its ID");
  assert(inputs.length === 3 && inputs.every(input => !input.includes("22 Elm")), "filters before embedding");
  const next = fakeHttp([], seen, { sections: [], reportId: replacementReportId,
    replyReports: [{ ...report, id: emailSnapshotId, report_sections: sections }] });
  const history = [{ role: "user", text: question }, { role: "assistant", text: first.answer, context_tools: first.context_tools }];
  const exact = await (await handle(historyRequest([...history, { role: "user", text: "When exactly did they reply?" }]), env(), next, fakeEmbedding(inputs))).json();
  assert(exact.answer.includes("Nov 20, 2026") && exact.answer.includes("10:00 AM EST") &&
    exact.as_of === report.generated_at && exact.blocks.length === 0, "reads the original message’s timestamp without repeating the search");
  const summary = await (await handle(historyRequest([...history, { role: "user", text: "What did he say in that reply?" }]), env(), next, fakeEmbedding(inputs))).json();
  assert(summary.answer.includes("push signing to next week") && summary.blocks.length === 0, "gives the saved evidence in text");
  assert(inputs.length === 3 && seen.openai.length === 1 &&
    !JSON.stringify(seen.openai).includes("bank hasn't sent the release"), "follow-up doesn't re-embed or send Gmail excerpts to OpenAI");
  const restricted = await (await handle(historyRequest([...history, { role: "user", text: "When exactly did they reply?" }]),
    env(), fakeHttp([], seen, { sections: [], reportId: replacementReportId }), fakeEmbedding(inputs))).json();
  assert(restricted.answer.includes("unavailable") && restricted.sources.length === 0, "rechecks permissions on the original report");
});

Deno.test("one question can query Follow Up Boss directly and search Gmail by meaning with independent dates", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const inputs: string[] = [];
  const deals = call("list_deals", { filter: "closed", date: "2026-11-01", through: "2026-11-30" });
  const semantic = call("get_email_evidence", { mode: "semantic", topic: "possible delay", deal_scope: "related" });
  const http = fakeHttp([{ tool_calls: [...deals.tool_calls, ...semantic.tool_calls] }],
    seen, { sections: [semanticDealSection, semanticEmailSection], reportId: emailSnapshotId });
  const text = "How many Follow Up Boss deals closed during November 2026, and find the attorney emails about possible delays?";
  const answer = await (await handle(ask(text), env(), http, fakeEmbedding(inputs))).json();
  assert(answer.answer.includes("one deal that entered its current closed stage") && answer.sources.some((s: any) => s.kind === "email"),
    "both direct numbers and semantic results appear in one response");
  assert(answer.blocks[1].items.some((m: any) => m.title.includes("22 Elm")), "does not apply the FUB date filter to the independent Gmail question");
  const continuation = fakeHttp([semantic], seen, { sections: [semanticDealSection, semanticEmailSection], reportId: emailSnapshotId });
  const scoped = await (await handle(historyRequest([
    { role: "user", text },
    { role: "assistant", text: answer.answer, context_tools: answer.context_tools },
    { role: "user", text: "Which attorney emails expressed concern about those deals?" },
  ]), env(), continuation, fakeEmbedding(inputs))).json();
  assert(scoped.context_tools[0].messageIds.join() === "m-delay", "those deals limits vector search to the prior FUB results");
});

Deno.test("semantic Gmail keeps ranked choices through a clarification and does not run for a direct lookup", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const inputs: string[] = [];
  const http = fakeHttp([call("get_email_evidence", { mode: "semantic", topic: "possible delay" }),
    call("get_email_evidence", { query: "policy information" })],
    seen, { sections: [semanticDealSection, semanticEmailSection], reportId: emailSnapshotId });
  const messages: unknown[] = [];
  async function turn(text: string) {
    messages.push({ role: "user", text });
    const result = await (await handle(historyRequest(messages), env(), http, fakeEmbedding(inputs))).json();
    messages.push({ role: "assistant", text: result.answer, context_tools: result.context_tools });
    return result;
  }
  const ranked = await turn("Find attorney emails about a potential delay");
  assert(ranked.context_tools[0].messageIds.length === 2, "multiple candidates are possible");
  const clarify = await turn("What did he say in that reply?");
  assert(clarify.answer.startsWith("Which email"), "asks which email before interpreting a pronoun");
  const selected = await turn("the second one");
  assert(selected.answer.includes("22 Elm Avenue") && selected.answer.includes("saved excerpt reads"),
    "the answer to the clarification completes the original request");
  const direct = await turn("Find the Gmail subject policy information");
  assert(direct.answer.includes("one matching message") && !direct.context_tools[0].messageIds && inputs.length === 4,
    "an exact search keeps the original direct path");
});

Deno.test("the configured embedding provider receives only the topic and eligible subject and excerpt text", async () => {
  const seen = { openai: [] as any[], restAuth: [] as string[] };
  const choice = call("get_email_evidence", { mode: "semantic", topic: "possible delay" });
  const base = fakeHttp([choice, choice], seen, { sections: [semanticDealSection, semanticEmailSection], reportId: emailSnapshotId });
  const requests: string[][] = [];
  const network = (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== "https://api.openai.com/v1/embeddings") return base(input, init);
    const call = JSON.parse(String(init?.body));
    assert(call.model === "text-embedding-3-small" && call.dimensions === 512, "uses the configured model and vector size");
    requests.push(call.input);
    const data = call.input.map((text: string, index: number) => ({
      index, embedding: Array.from({ length: 512 }, (_, i) => (i === (/possible delay|push signing/i.test(text) ? 0 : 1) ? 1 : 0)),
    })).reverse();
    return Promise.resolve(Response.json({ data }));
  };
  const text = "Find Gmail emails about a potential delay during November 2026";
  const disabled = await (await handle(ask(text), env(), network)).json();
  assert(disabled.answer.includes("temporarily unavailable") && requests.length === 0, "disabled provider sends no email text");
  const enabled = await (await handle(ask(text), env({ ROTOLO_GMAIL_EMBED_PROVIDER: "openai" }), network)).json();
  assert(enabled.context_tools[0].messageIds.join() === "m-delay", "uses the response indexes to match the vectors to the original messages");
  const inputs = requests[0].join("\n");
  assert(requests.length === Number(1) && requests[0][0] === "possible delay" &&
    !inputs.includes("counsel@example.test") && !inputs.includes("m-delay") && !inputs.includes("22 Elm") &&
    !inputs.includes("2026-11-20"), "sends only the authorized subjects and excerpts within the date filter");
});

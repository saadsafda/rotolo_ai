import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { handle } from "./index.ts";
import { render } from "./reply.ts";
import { readTiller, readTillerStatus, tillerMonthWindow } from "./tiller.ts";

async function sheetsFixture(headers: string[], columns: (string | number)[][]) {
  const key = await crypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, hash: "SHA-256", publicExponent: new Uint8Array([1, 0, 1]),
  }, true, ["sign"]);
  const privateKey = await crypto.subtle.exportKey("pkcs8", key.privateKey);
  const cfg = { sheetId: "test-sheet", credentials: JSON.stringify({
    client_email: "feed@example.test", private_key: btoa(String.fromCharCode(...new Uint8Array(privateKey))),
  }) };
  const calls: string[][] = [];
  const http = ((input: string, init?: RequestInit) => {
    if (input === "https://oauth2.googleapis.com/token") {
      const assertion = (init?.body as URLSearchParams).get("assertion")!;
      const claim = JSON.parse(atob(assertion.split(".")[1].replaceAll("-", "+").replaceAll("_", "/")));
      assertEquals(claim.scope, "https://www.googleapis.com/auth/spreadsheets.readonly");
      return Promise.resolve(Response.json({ access_token: "test-token" }));
    }
    const url = new URL(input);
    assertEquals(url.host, "sheets.googleapis.com");
    assertEquals(url.pathname, "/v4/spreadsheets/test-sheet/values:batchGet");
    assertEquals(new Headers(init?.headers).get("authorization"), "Bearer test-token");
    const ranges = url.searchParams.getAll("ranges");
    calls.push(ranges);
    const values = ranges.length === 1 ? [[headers]] : columns.map(column => [column]);
    return Promise.resolve(Response.json({ valueRanges: values.map(values => ({ values })) }));
  }) as typeof fetch;
  return { cfg, http, calls };
}

Deno.test("Tiller requests only selected columns and returns one historical balance per account ID", async () => {
  const { cfg, http, calls } = await sheetsFixture(
    ["Date", "Time", "Account", "Account #", "Institution", "Balance", "Account ID"],
    [
      ["11/23/2026", "11/24/2026", "11/25/2026", "11/26/2026"],
      ["test-a", "test-b", "test-a", "test-a"],
      ["Checking", "Checking", "Checking", "Checking"],
      [100, 200, 199, 500],
      [0, 0, 0, 0],
    ],
  );
  const result = await readTiller(http, cfg, { mode: "balances", date: "2026-11-25" }, "2026-11-30");
  assertEquals(result.blocks, [{ type: "list", title: "Tiller balances", items: [
    { title: "Checking", subtitle: "2026-11-25", trailing: "$199.00" },
    { title: "Checking", subtitle: "2026-11-24", trailing: "$200.00" },
  ] }]);
  assertEquals(calls[1], ["'Balance History'!A2:A", "'Balance History'!G2:G", "'Balance History'!C2:C", "'Balance History'!F2:F", "'Balance History'!B2:B"]);
});

Deno.test("Tiller transactions preserve signed amounts and deduplicate entries within the requested period", async () => {
  const { cfg, http, calls } = await sheetsFixture(
    ["Date", "Description", "Category", "Amount", "Account", "Account #", "Transaction ID"],
    [
      ["11/23/2026", "11/24/2026", "11/24/2026", "11/25/2026", "11/26/2026"],
      ["outside", "expense", "expense", "refund", "after-range"],
      ["Checking", "Checking", "Checking", "Checking", "Checking"],
      [100, -19.99, -19.99, 5.5, 500],
      ["Before period", "Office supplies", "Office supplies", "Refund", "After period"],
      ["Income", "Office", "Office", "Office", "Income"],
    ],
  );
  const result = await readTiller(http, cfg, { mode: "transactions", date: "2026-11-24", through: "2026-11-25" }, "2026-11-30");
  assertEquals(result.blocks, [{ type: "list", title: "Tiller transactions", items: [
    { title: "Refund", subtitle: "2026-11-25 · Checking · Office", trailing: "$5.50" },
    { title: "Office supplies", subtitle: "2026-11-24 · Checking · Office", trailing: "-$19.99" },
  ] }]);
  assertEquals(calls[1], ["'Transactions'!A2:A", "'Transactions'!G2:G", "'Transactions'!E2:E", "'Transactions'!D2:D", "'Transactions'!B2:B", "'Transactions'!C2:C"]);
});

Deno.test("Tiller status checks both tabs and uses the newest saved date without reading financial values", async () => {
  const { cfg, http: token } = await sheetsFixture([], []);
  const requested: string[] = [];
  let transactionsAvailable = true;
  const http = ((input: string, init?: RequestInit) => {
    if (input === "https://oauth2.googleapis.com/token") return token(input, init);
    const [range] = new URL(input).searchParams.getAll("ranges");
    requested.push(range);
    const balances = range.startsWith("'Balance History'!");
    if (!balances && !transactionsAvailable) return Promise.resolve(new Response(null, { status: 403 }));
    const values = range.endsWith("1:1") ? [balances
      ? ["Date", "Account ID", "Account", "Balance", "Time"]
      : ["Date", "Transaction ID", "Account", "Amount", "Description", "Category"]]
      : [balances ? ["12/01/2026", "11/30/2026"] : ["11/29/2026", "12/02/2026"]];
    return Promise.resolve(Response.json({ valueRanges: [{ values }] }));
  }) as typeof fetch;
  assertEquals(await readTillerStatus(http, cfg), { status: "connected", last_data_date: "2026-12-02" });
  assertEquals(requested.sort(), ["'Balance History'!1:1", "'Balance History'!A2:A", "'Transactions'!1:1", "'Transactions'!A2:A"]);
  transactionsAvailable = false;
  assertEquals(await readTillerStatus(http, cfg), { status: "partial", last_data_date: "2026-12-01" });
  assertEquals(await readTillerStatus(http, { ...cfg, credentials: "{}" }), { status: "unavailable", last_data_date: null });
});

Deno.test("Tiller spending uses the full filtered range and excludes credits and identified transfers", async () => {
  const smallCharges = Array.from({ length: 13 }, (_, i) =>
    ["11/25/2026", `small-${i}`, "Spark Cash Select", -1.25, "Office supplies", "Supplies", "Expense"]);
  const purchases = [
    ...smallCharges,
    ["11/1/2026", "largest", "Spark Cash Select", -325.50, "Roof materials", "Materials", "Expense"],
    ["11/1/2026", "largest", "Spark Cash Select", -325.50, "Roof materials", "Materials", "Expense"],
    ["11/12/2026", "payment", "Spark Cash Select", 4000, "Capital One Mobile Pymt", "Credit Card Payment", "Transfer"],
    ["11/13/2026", "credit", "Spark Cash Select", 25, "Merchant refund", "Materials", "Expense"],
    ["11/14/2026", "transfer", "Spark Cash Select", -1500, "Reserve funding", "Reserve", "Transfer"],
    ["11/15/2026", "card-payment", "Spark Cash Select", -2000, "Card payment", "Credit Card Payment", ""],
    ["11/16/2026", "other", "Other Card", -970, "Other card expense", "Materials", "Expense"],
    ["12/1/2026", "next", "Spark Cash Select", -2000, "Outside date range", "Materials", "Expense"],
  ];
  const { cfg, http } = await sheetsFixture(["Date", "Transaction ID", "Account", "Amount", "Description", "Category", "Type"],
    Array.from({ length: 7 }, (_, column) => purchases.map(row => row[column])));
  const scope = { account: "Spark Cash Select", date: "2026-11-01", through: "2026-11-30" };
  const total = await readTiller(http, cfg, { ...scope, mode: "spending" }, "2026-12-01");
  assertEquals(render(total.reply!), "Recorded spending was $341.75 on Spark Cash Select from 2026-11-01 through 2026-11-30.");
  const biggest = await readTiller(http, cfg, { ...scope, mode: "largest_expense" }, "2026-12-01");
  assertEquals(render(biggest.reply!), "The biggest expense was $325.50 for Roof materials on 2026-11-01. I checked transactions on Spark Cash Select from 2026-11-01 through 2026-11-30.");
  assertEquals(tillerMonthWindow("last month", "2027-01-15"), { date: "2026-12-01", through: "2026-12-31" });
});

Deno.test("the biggest-expense follow-up keeps the spending question’s account and calendar month", async () => {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const { date, through } = tillerMonthWindow("last month", today)!;
  const { cfg, http: sheets } = await sheetsFixture(["Date", "Transaction ID", "Account", "Amount", "Description", "Category"], [
    [date, through, today], ["first", "unrelated", "this-month"], ["Spark Cash Select", "Other card", "Spark Cash Select"],
    [-99, -600, -500], ["Test merchant", "Other account", "This month"], ["", "", ""],
  ]);
  const env = { get: (key: string) => ({ SUPABASE_URL: "https://db.test", SUPABASE_ANON_KEY: "pk", OPENAI_API_KEY: "sk",
    TILLER_ASSISTANT_USER_ID: "allowed", TILLER_SHEET_ID: cfg.sheetId, TILLER_GOOGLE_SERVICE_ACCOUNT: cfg.credentials,
  } as Record<string, string>)[key] };
  let modelCalls = 0;
  const http = ((input: string, init?: RequestInit) => {
    if (input.endsWith("/auth/v1/user")) return Promise.resolve(Response.json({ id: "allowed" }));
    if (input.startsWith("https://db.test/rest/")) return Promise.resolve(Response.json(input.includes("/profiles?") ? [{ active: true }] : []));
    if (input.endsWith("/chat/completions")) {
      modelCalls++;
      return Promise.resolve(Response.json({ choices: [{ message: { tool_calls: [{ function: {
        name: "get_tiller", arguments: JSON.stringify({ mode: "transactions", account: "Spark Cash Select", date: today }),
      } }] } }] }));
    }
    return sheets(input, init);
  }) as typeof fetch;
  const ask = (messages: unknown[]) => new Request("https://fn.test/ask-portfolio", {
    method: "POST", headers: { authorization: "Bearer user-jwt" }, body: JSON.stringify({ messages }),
  });
  const question = { role: "user", text: "How much did we spend last month on Spark Cash Select?" };
  const first = await (await handle(ask([question]), env, http)).json();
  assertEquals(first.answer, `Recorded spending was $99.00 on Spark Cash Select from ${date} through ${through}.`);
  const second = await (await handle(ask([question, { role: "assistant", text: first.answer, context_tools: first.context_tools },
    { role: "user", text: "what was the biggest expense?" }]), env, http)).json();
  assertEquals(second.context_tools, [{ name: "get_tiller", args: { mode: "largest_expense", account: "Spark Cash Select", date, through } }]);
  assertEquals(second.answer, `The biggest expense was $99.00 for Test merchant on ${date}. I checked transactions on Spark Cash Select from ${date} through ${through}.`);
  assertEquals(modelCalls, 1);
});

Deno.test("the Tiller chat answers account count and expenses and handles a saved clarification in the same conversation", async () => {
  const balances = await sheetsFixture(["Date", "Account ID", "Account", "Balance", "Time"], [
    ["11/29/2026", "11/30/2026", "11/28/2026"],
    ["card", "card", "checking"],
    ["Spark Cash Select", "Spark Cash Select", "Checking"],
    [-100, -120, 300],
    [0, 0, 0],
  ]);
  const transactions = await sheetsFixture(["Date", "Transaction ID", "Account", "Amount", "Description", "Category"], [
    ["11/01/2026", "11/30/2026", "12/01/2026"],
    ["one", "two", "outside"],
    ["Spark Cash Select", "Checking", "Checking"],
    [-99, -55, -500],
    ["Merchant A", "Merchant B", "Outside range"],
    ["", "", ""],
  ]);
  const env = { get: (key: string) => ({
    SUPABASE_URL: "https://db.test",
    SUPABASE_ANON_KEY: "pk",
    OPENAI_API_KEY: "sk",
    TILLER_ASSISTANT_USER_ID: "allowed",
    TILLER_SHEET_ID: balances.cfg.sheetId,
    TILLER_GOOGLE_SERVICE_ACCOUNT: balances.cfg.credentials,
  } as Record<string, string>)[key] };
  let modelCalls = 0;
  const pendingQuestion = "Which Tiller account and date range should I check?";
  const http = ((input: string, init?: RequestInit) => {
    if (input.endsWith("/auth/v1/user")) return Promise.resolve(Response.json({ id: "allowed" }));
    if (input.startsWith("https://db.test/rest/")) return Promise.resolve(Response.json(input.includes("/profiles?") ? [{ active: true }] : []));
    if (input.endsWith("/chat/completions")) {
      modelCalls++;
      return Promise.resolve(Response.json({ choices: [{ message: { tool_calls: [{ function: {
        name: "clarify_request", arguments: JSON.stringify({ question: pendingQuestion }),
      } }] } }] }));
    }
    return input.includes("Transactions") ? transactions.http(input, init) : balances.http(input, init);
  }) as typeof fetch;
  const messages: unknown[] = [];
  async function turn(text: string) {
    messages.push({ role: "user", text });
    const req = new Request("https://fn.test/ask-portfolio", {
      method: "POST", headers: { authorization: "Bearer user-jwt" }, body: JSON.stringify({ messages }),
    });
    const result = await (await handle(req, env, http)).json();
    messages.push({ role: "assistant", text: result.answer, context_tools: result.context_tools });
    return result;
  }
  const overview = await turn("what’s update on tiler ?");
  assertEquals(overview.answer.includes("financial accounts"), true);
  const expenses = await turn("expenses");
  assertEquals(expenses.context_tools[0].args.mode, "spending");
  assertEquals(expenses.answer.includes("across the connected accounts"), true);
  const clarification = await turn("Can you check a different Tiller account?");
  assertEquals(clarification.answer, pendingQuestion);
  const yes = await turn("yes");
  assertEquals(yes.answer, pendingQuestion);
  assertEquals(yes.context_tools, clarification.context_tools);
  const dates = await turn("check expense from tiller on the date of 1-11 2026 to 30 11 2026");
  assertEquals(dates.answer, "Recorded spending was $154.00 across the connected accounts from 2026-11-01 through 2026-11-30.");
  const largest = await turn("what was the biggest expense?");
  assertEquals(largest.answer.includes("$99.00 for Merchant A"), true);
  const accounts = await turn("how many tiller accounts we have ?");
  assertEquals(accounts.answer.includes("2 financial accounts. They are Spark Cash Select, Checking."), true);
  const ambiguous = await turn("check expenses in Tiller from 03/04/2026 to 05/06/2026");
  assertEquals(ambiguous.answer.startsWith("Which date did you mean?"), true);
  assertEquals(modelCalls, 1);
});

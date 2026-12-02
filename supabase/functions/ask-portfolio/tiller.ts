import { combine, say } from "./reply.ts";
import { validDate } from "./time_window.ts";
import { money, type ToolResult } from "./tools.ts";

export const tillerTool = {
  name: "get_tiller",
  description: "Read Harry's private Tiller feed. Use accounts for an overview, count or names of the financial accounts, spending for total expenses, largest_expense for the biggest expense, transactions to list records, or balances for balances. Supply a named account when requested and leave it out to check all connected accounts. Reuse account and dates for related follow-ups unless changed.",
  parameters: { type: "object", properties: {
    mode: { type: "string", enum: ["accounts", "balances", "transactions", "spending", "largest_expense"] },
    date: { type: "string", description: "Requested date or start date in YYYY-MM-DD" },
    through: { type: "string", description: "Last date of a transaction range in YYYY-MM-DD, inclusive" },
    account: { type: "string", description: "Account name from the question" },
  }, required: ["mode"], additionalProperties: false },
};
type Config = { sheetId: string; credentials: string };
type Cell = string | number | boolean | null;
type Entry = { id: string; date: string; account: string; amount: number; label?: string; category?: string; categoryType?: string };
type Args = { mode?: string; date?: string; through?: string; account?: string };
type SheetReader = (tab: string, ranges: string[], dimension: "ROWS" | "COLUMNS") => Promise<{ values?: Cell[][] }[]>;

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
const MAX_DATA_ROWS = 20_000;
const encode = (value: string | Uint8Array) => btoa(typeof value === "string" ? value : String.fromCharCode(...value))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function authorize(http: typeof fetch, credentials: string): Promise<string> {
  const account = JSON.parse(credentials);
  if (typeof account.client_email !== "string" || typeof account.private_key !== "string") throw Error("Missing service identity");
  const key = await crypto.subtle.importKey("pkcs8",
    Uint8Array.from(atob(account.private_key.replace(/-----[^-]+-----|\s/g, "")), value => value.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000);
  const claim = encode(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." +
    encode(JSON.stringify({ iss: account.client_email, scope: SCOPE, aud: TOKEN_ENDPOINT, iat: now, exp: now + 600 }));
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(claim));
  const response = await http(TOKEN_ENDPOINT, {
    method: "POST", signal: AbortSignal.timeout(7_000),
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: claim + "." + encode(new Uint8Array(signature)),
    }),
  });
  if (!response.ok) throw Error("Google authorization failed");
  const token = (await response.json()).access_token;
  if (typeof token !== "string" || !token) throw Error("Google authorization returned no token");
  return token;
}

function columnLabel(index: number): string {
  const name = String.fromCharCode(65 + index % 26);
  return index < 26 ? name : columnLabel(Math.floor(index / 26) - 1) + name;
}

function sheetDate(value: Cell): string | undefined {
  if (typeof value === "string") {
    if (validDate(value)) return value;
    const parts = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!parts) return;
    const date = `${parts[3]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`;
    return validDate(date) ? date : undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1 || value > 100_000) return;
  return new Date(Date.UTC(1899, 11, 30) + Math.floor(value) * 86_400_000).toISOString().slice(0, 10);
}

async function openSheet(http: typeof fetch, cfg: Config): Promise<SheetReader> {
  const token = await authorize(http, cfg.credentials);
  const endpoint = "https://sheets.googleapis.com/v4/spreadsheets/" + encodeURIComponent(cfg.sheetId) + "/values:batchGet";
  const auth = { authorization: "Bearer " + token };
  return async (tab, ranges, dimension) => {
    const params = new URLSearchParams({ majorDimension: dimension, valueRenderOption: "UNFORMATTED_VALUE" });
    for (const range of ranges) params.append("ranges", "'" + tab + "'!" + range);
    const response = await http(endpoint + "?" + params, { headers: auth, signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw Error("Tiller sheet read failed");
    const payload = await response.json();
    if (!Array.isArray(payload.valueRanges) || payload.valueRanges.length !== ranges.length) throw Error("Ranges missing");
    return payload.valueRanges as { values?: Cell[][] }[];
  };
}

async function dataColumns(read: SheetReader, tab: string, balances: boolean, includeType = false): Promise<string[]> {
  const [first] = await read(tab, ["1:1"], "ROWS");
  const headers = (first.values?.[0] ?? []).map(value => String(value).trim().toLowerCase());
  const fields = balances
    ? ["date", "account id", "account", "balance", "time"]
    : ["date", "transaction id", "account", "amount", "description", "category"];
  const columns = fields.map(name => headers.indexOf(name));
  if (columns.some(index => index < 0)) throw Error("Tiller column header missing");
  const type = headers.indexOf("type");
  if (includeType && type >= 0) columns.push(type);
  return columns.map(index => {
    const column = columnLabel(index);
    return column + "2:" + column;
  });
}

async function readEntries(http: typeof fetch, cfg: Config, balances: boolean, includeType = false): Promise<Entry[]> {
  const tab = balances ? "Balance History" : "Transactions";
  const read = await openSheet(http, cfg);
  const values = await read(tab, await dataColumns(read, tab, balances, includeType), "COLUMNS");
  const [dates, ids, accounts, amounts, labels, categories, types] = values.map(range => range.values?.[0] ?? []);
  if ([dates, ids, accounts, amounts, labels].some(column => column.length > MAX_DATA_ROWS)) throw Error("Tiller range exceeds limit");
  const byId = new Map<string, { entry: Entry; time: number }>();
  const rows: Entry[] = [];
  for (let i = 0; i < dates.length; i++) {
    const date = sheetDate(dates[i]);
    const id = ids[i];
    const value = amounts[i];
    if (dates[i] == null || dates[i] === "") continue;
    if (!date || typeof id !== "string" || !id || typeof value !== "number" || !Number.isSafeInteger(Math.round(value * 100))) {
      throw Error("Invalid data in the Tiller sheet");
    }
    const entry = { id, date, account: String(accounts[i] ?? "Account"), amount: Math.round(value * 100),
      label: balances ? undefined : String(labels[i] ?? "Transaction"), category: balances ? undefined : String(categories?.[i] ?? ""),
      categoryType: types ? String(types[i] ?? "").trim().toLowerCase() : undefined };
    if (!balances) {
      if (!byId.has(id)) rows.push(entry);
      byId.set(id, { entry, time: 0 });
      continue;
    }
    const time = typeof labels[i] === "number" ? labels[i] as number : 0;
    // The date filter is applied before choosing the latest balance per account.
    byId.set(id + "\u0000" + date + "\u0000" + time, { entry, time });
  }
  return balances ? [...byId.values()].sort((a, b) =>
    b.entry.date.localeCompare(a.entry.date) || b.time - a.time
  ).map(({ entry }) => entry) : rows.sort((a, b) => b.date.localeCompare(a.date));
}

export async function readTillerStatus(http: typeof fetch, cfg: Config) {
  try {
    const read = await openSheet(http, cfg);
    const sheets = await Promise.allSettled([true, false].map(async balances => {
      const tab = balances ? "Balance History" : "Transactions";
      const [dateColumn] = await dataColumns(read, tab, balances);
      const [range] = await read(tab, [dateColumn], "COLUMNS");
      const dates = range.values?.[0] ?? [];
      if (dates.length > MAX_DATA_ROWS) throw Error("Tiller range exceeds limit");
      let newest: string | null = null;
      for (const value of dates) {
        if (value == null || value === "") continue;
        const date = sheetDate(value);
        if (!date) throw Error("Invalid Tiller date");
        if (!newest || date > newest) newest = date;
      }
      return newest;
    }));
    const available = sheets.flatMap(sheet => sheet.status === "fulfilled" ? [sheet.value] : []);
    return {
      status: available.length === 2 ? "connected" : available.length ? "partial" : "unavailable",
      last_data_date: available.filter(date => date != null).sort().at(-1) ?? null,
    };
  } catch {
    return { status: "unavailable", last_data_date: null };
  }
}

const message = (reply: NonNullable<ToolResult["reply"]>): ToolResult =>
  ({ reply, data: {}, blocks: [], sources: [], amounts: [], suggestions: [] });

export function tillerMonthWindow(text: string, today: string) {
  const month = text.match(/\b(last|this) month\b/i)?.[1].toLowerCase();
  if (!month) return;
  const first = new Date(today.slice(0, 7) + "-01T00:00:00Z");
  if (month === "this") return { date: first.toISOString().slice(0, 10), through: today };
  const last = new Date(+first - 86_400_000).toISOString().slice(0, 10);
  return { date: last.slice(0, 7) + "-01", through: last };
}

export function tillerTrailingWindow(today: string, days = 30) {
  return {
    date: new Date(Date.parse(today + "T00:00:00Z") - (days - 1) * 86_400_000).toISOString().slice(0, 10),
    through: today,
  };
}

function isExpense(row: Entry): boolean {
  if (row.amount >= 0 || row.categoryType === "transfer" || row.categoryType === "income") return false;
  if (row.categoryType === "expense") return true;
  return !/^(?:transfers?|(?:credit )?card payments?)$/i.test(row.category?.trim() ?? "") &&
    !/\b(?:credit card (?:payment|pymt)|(?:mobile|online|automatic) (?:card payment|pymt))\b/i.test(row.label ?? "");
}

function expenseResult(rows: Entry[], args: Args, start: string, end: string): ToolResult {
  const accounts = new Set(rows.map(row => row.account));
  if (args.account && accounts.size > 1) return message(say`Several Tiller accounts match ${args.account}. Which account should I use?`);
  const scope = args.account ? say` on ${rows[0]?.account ?? args.account} from ${start} through ${end}.`
    : say` across the connected accounts from ${start} through ${end}.`;
  const expenses = rows.filter(isExpense);
  const result = (reply: NonNullable<ToolResult["reply"]>, amount?: number): ToolResult => ({
    ...message(reply),
    sources: [{ kind: "ledger", title: "Tiller", subtitle: "Connected sheet · Transactions" }],
    amounts: amount == null ? [] : [money(amount)],
  });
  if (!expenses.length) return result(combine(say`I found no recorded expenses`, scope));
  if (args.mode === "largest_expense") {
    const largest = expenses.reduce((best, row) => row.amount < best.amount ? row : best);
    return result(combine(say`The biggest expense was ${money(-largest.amount)} for ${largest.label ?? "a transaction"} on ${largest.date}.`,
      combine(say` I checked transactions`, scope)), -largest.amount);
  }
  const total = expenses.reduce((sum, row) => sum - row.amount, 0);
  if (!Number.isSafeInteger(total)) return result(say`The recorded spending total is too large to calculate reliably.`);
  return result(combine(say`Recorded spending was ${money(total)}`, scope), total);
}

export async function readTiller(http: typeof fetch, cfg: Config, args: Args, today: string): Promise<ToolResult> {
  const accounts = args.mode === "accounts";
  const balances = args.mode === "balances" || accounts;
  const expenses = args.mode === "spending" || args.mode === "largest_expense";
  if (!balances && !expenses && args.mode !== "transactions") return message(say`Would you like Tiller account balances or transactions for a particular date?`);
  const end = args.through ?? args.date ?? today;
  const start = args.date ?? tillerTrailingWindow(today).date;
  if (!validDate(start) || !validDate(end) || start > end || balances && args.through) {
    return message(say`Which date or date range should I check in Tiller?`);
  }
  try {
    const matches = (await readEntries(http, cfg, balances, expenses)).filter(entry => entry.date <= end &&
      (balances || entry.date >= start) &&
      (!args.account || entry.account.toLowerCase().includes(args.account.toLowerCase())));
    if (expenses) return expenseResult(matches, args, start, end);
    const accountIds = new Set<string>();
    const rows = balances ? matches.filter(entry => !accountIds.has(entry.id) && accountIds.add(entry.id)) : matches;
    if (accounts) {
      const names = rows.map(row => row.account).join(", ");
      return {
        ...message(!rows.length ? say`The connected Tiller sheet has no saved account balances.`
          : rows.length === 1 ? say`The connected Tiller sheet lists one financial account, ${names}. Its latest balance is dated ${rows[0].date}.`
          : say`The connected Tiller sheet lists ${rows.length} financial accounts. They are ${names}. The newest balance is dated ${rows[0].date}.`),
        sources: [{ kind: "ledger", title: "Tiller", subtitle: "Connected sheet · Balance History" }],
        suggestions: ["Show expenses for the last 30 days", "Show Tiller balances"],
      };
    }
    const reply = !rows.length ? say`Tiller has no matching entries in the connected sheet for that request.`
      : balances ? say`Tiller recorded balances for ${rows.length} accounts as of ${end}. Each account shows its latest available balance date.`
      : say`The connected Tiller sheet contains ${rows.length} matching transactions from ${start} through ${end}.`;
    return {
      ...message(reply),
      blocks: rows.length ? [{
        type: "list", title: balances ? "Tiller balances" : "Tiller transactions",
        items: rows.slice(0, 12).map(row => ({
          title: balances ? row.account : row.label ?? "Transaction",
          subtitle: [row.date, balances ? "" : row.account, row.category].filter(Boolean).join(" · "),
          trailing: money(row.amount),
        })),
      }] : [],
      sources: [{ kind: "ledger", title: "Tiller", subtitle: balances ? "Connected sheet · Balance History" : "Connected sheet · Transactions" }],
    };
  } catch {
    return message(say`I couldn’t read the connected Tiller sheet. The feed may be unavailable or missing required columns.`);
  }
}

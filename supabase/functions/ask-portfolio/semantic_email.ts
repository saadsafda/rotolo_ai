import { combine, say } from "./reply.ts";
import type { EmbedBatch } from "./email_embeddings.ts";
import { validDate } from "./time_window.ts";
import type { Ctx, ToolResult } from "./tools.ts";

const maxCandidates = 240;
const maxResults = 5;
// Embeddings supply relevance, and exact topic terms break close ties.
const minSimilarity = 0.28;
const vectors = new Map<string, Float32Array>();
const encoder = new TextEncoder();

async function embedSearch(topic: string, texts: string[], inference: EmbedBatch, signal: AbortSignal, cache: boolean) {
  if (!cache) return inference([topic, ...texts], signal);
  const keys = await Promise.all(texts.map(async text =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))).join(",")));
  const available = new Map<string, Float32Array>();
  const misses = new Map<string, string>();
  keys.forEach((key, i) => {
    const vector = vectors.get(key);
    if (vector) available.set(key, vector);
    else misses.set(key, texts[i]);
  });
  const [query, ...additions] = await inference([topic, ...misses.values()], signal);
  [...misses.keys()].forEach((key, i) => {
    const value = additions[i];
    if (!value) return;
    if (vectors.size >= 2 * maxCandidates) vectors.delete(vectors.keys().next().value!);
    vectors.set(key, value);
    available.set(key, value);
  });
  return [query, ...keys.map(key => available.get(key) ?? null)];
}

function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    aa += a[i] ** 2;
    bb += b[i] ** 2;
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

type Email = { id: string; subject: string; excerpt: string; sender: string; date: string; day: string; dealId?: number; property?: string };
type Args = { topic?: string; query?: string; date?: string; through?: string; detail?: string };
type SemanticResult = ToolResult & { messageIds: string[] };
const words = (text: string) => " " + text.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "")
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim() + " ";

export async function semanticEmail(
  ctx: Ctx, args: Args, messageIds: string[] | undefined, inference: EmbedBatch, dealIds?: number[] | null, cache = false,
): Promise<SemanticResult> {
  const result = (reply: NonNullable<ToolResult["reply"]>, rows: Email[] = [], source = false): SemanticResult => ({
    reply, messageIds: rows.map(row => row.id), data: {}, amounts: [], suggestions: [],
    sources: source ? [{
      kind: "email", title: "Harry’s saved attorney emails", subtitle: "Gmail · 90-day report",
      route: ctx.report ? "/reports/" + ctx.report.id : undefined,
    }] : [],
    blocks: !rows.length || args.detail === "summary" || args.detail === "timestamp" ? [] : [{
      type: "list", title: "Attorney email matches", items: rows.map(row => ({
        title: row.subject,
        subtitle: [row.sender, row.day, row.property, row.excerpt].filter(Boolean).join(" · "),
        route: row.dealId && row.property ? "/more/deals/" + row.dealId : undefined,
      })),
    }],
  });
  const email = ctx.sections.email_evidence;
  if (!email || email.status === "unavailable" || email.payload?.mailbox_verified !== true) {
    return result(say`Harry’s saved Gmail attorney emails are unavailable for this lookup.`);
  }
  if (dealIds === null) return result(say`Which deals should I use for the attorney email search?`);
  const dealFilter = dealIds ? new Set(dealIds) : null;
  if (args.through && !args.date || args.date &&
    (!validDate(args.date) || !validDate(args.through ?? args.date) || args.date > (args.through ?? args.date))) {
    return result(say`Which dates should I search in Gmail? You can spell out the month or use year-month-day.`);
  }
  const deals = new Map<number, string>();
  const dealSection = ctx.sections.fub_deals;
  if (dealSection && dealSection.status !== "unavailable" && Array.isArray(dealSection.payload?.deals)) {
    for (const deal of dealSection.payload.deals) {
      if (Number.isSafeInteger(deal.deal_id) && typeof deal.property === "string") deals.set(deal.deal_id, deal.property);
    }
  }
  const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: ctx.timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  const dateFormat = new Intl.DateTimeFormat("en-US", {
    timeZone: ctx.timezone, month: "short", day: "numeric", year: "numeric",
    ...(args.detail === "timestamp" ? { hour: "numeric", minute: "2-digit", timeZoneName: "short" } : {}),
  });
  const allowed = new Map<string, Email>();
  const rows: unknown[] = Array.isArray(email.payload.items) ? email.payload.items : [];
  const filter = args.query ? words(args.query) : null;
  const incompleteReport = email.status !== "complete" || email.coverage?.next_page_pending === true;
  if (filter && !filter.trim()) return result(say`Which sender, subject, or property should I search in Gmail?`);
  for (const value of rows) {
    const row = value as {
      message_id?: unknown; kind?: unknown; date?: unknown; from?: unknown; subject?: unknown;
      excerpt?: unknown; mapping?: unknown; deal_id?: number;
    } | null;
    if (row?.kind !== "ATTORNEY_MESSAGE" || typeof row.message_id !== "string" ||
      typeof row.date !== "string" || !Number.isFinite(Date.parse(row.date))) continue;
    const day = dayFormat.format(new Date(row.date));
    if (args.date && (day < args.date || day > (args.through ?? args.date))) continue;
    const dealId = row.mapping === "UNIQUE_PROPERTY_DEAL" && Number.isSafeInteger(row.deal_id) ? row.deal_id : undefined;
    if (dealFilter && (dealId === undefined || !dealFilter.has(dealId))) continue;
    const property = dealId === undefined ? undefined : deals.get(dealId);
    const subject = typeof row.subject === "string" ? row.subject.slice(0, 240) : "(No subject)";
    const sender = typeof row.from === "string" && row.from.trim() ? row.from.slice(0, 240) : "Sender unavailable";
    if (filter && ![sender, subject, property ?? "", String(dealId ?? "")].some(value => words(value).includes(filter))) continue;
    const excerpt = typeof row.excerpt === "string" ? row.excerpt.slice(0, 320).trim() : "";
    allowed.set(row.message_id, { id: row.message_id, subject, excerpt, sender, date: row.date, day, dealId, property });
  }
  const display = (matches: Email[], partial = false) => {
    if (!matches.length) return result(combine(say`I couldn’t find a close match in the saved 90-day attorney email report for that search.`,
      incompleteReport ? say` The saved report has partial coverage.` : say``), [], true);
    const [first] = matches;
    let answer = matches.length > 1 ? say`Here are the closest matches in Harry’s saved attorney emails.`
      : first.property ? say`${first.sender} sent “${first.subject}” about ${first.property} on ${dateFormat.format(new Date(first.date))}.`
      : say`${first.sender} sent “${first.subject}” on ${dateFormat.format(new Date(first.date))}.`;
    if (args.detail === "summary" && matches.length === 1) {
      const points = Array.from(new Intl.Segmenter("en", { granularity: "sentence" }).segment(first.excerpt))
        .slice(0, 2).map(part => part.segment.trim()).join(" ");
      answer = combine(answer, points ? say` The saved excerpt reads, “${points}”` : say` The report has no readable excerpt for this email.`);
    }
    if (args.date && !messageIds) {
      answer = combine(answer, args.through && args.through !== args.date
        ? say` I searched saved messages dated ${args.date} through ${args.through}.`
        : say` I searched saved messages dated ${args.date}.`);
    }
    if (partial || incompleteReport) {
      answer = combine(answer, say` Search coverage was partial.`);
    }
    return result(answer, matches, true);
  };

  if (messageIds) {
    const selected = messageIds.flatMap(id => allowed.has(id) ? [allowed.get(id)!] : []);
    if (selected.length !== messageIds.length) return result(say`I can’t verify that saved email in the original report. Try searching for it again.`);
    return display(selected);
  }
  if (!args.topic?.trim()) return result(say`What topic should I look for in the saved attorney emails?`);
  if (!allowed.size) return display([]);
  try {
    const candidates = [...allowed.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, maxCandidates);
    const [topic, ...values] = await embedSearch(args.topic, candidates.map(row => row.subject + "\n" + row.excerpt),
      inference, AbortSignal.timeout(15_000), cache);
    if (!topic) throw Error("Gmail topic embedding unavailable");
    const documents = candidates.flatMap((row, i) => values[i] ? [{ row, value: values[i]! }] : []);
    const partial = documents.length < allowed.size;
    const terms = new Set(words(args.topic).trim().split(" ").filter(word =>
      word.length >= 4 && !["about", "with", "from", "their", "that", "when", "attorney", "email", "property", "deal"].includes(word)));
    const scored = documents.flatMap(({ row, value }) => {
      const similarity = cosine(topic, value);
      if (similarity < minSimilarity) return [];
      const content = new Set(words(row.subject + " " + row.excerpt).trim().split(" "));
      const overlap = [...terms].filter(term => content.has(term)).length;
      return [{ row, score: similarity + Math.min(overlap, 3) * 0.03 }];
    }).sort((a, b) => b.score - a.score || b.row.date.localeCompare(a.row.date));
    const matches = scored.filter(item => item.score >= scored[0].score - 0.065)
      .slice(0, maxResults).map(item => item.row);
    if (!matches.length && partial) return result(say`I couldn’t finish searching the saved attorney emails by meaning. You can narrow the search to a property or date range.`, [], true);
    return display(matches, partial);
  } catch {
    return result(say`Gmail topic search is temporarily unavailable. You can still search for a specific sender, property, or subject.`);
  }
}

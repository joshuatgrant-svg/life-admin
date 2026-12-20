// Life Admin MCP server — Supabase Edge Function
// Stateless MCP over Streamable HTTP (JSON responses). Auth = secret path segment.
import { createClient } from "npm:@supabase/supabase-js@2";
import { recentStats, refreshStats, statsSummary } from "./stats.ts";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const SERVER = { name: "life-admin", version: "1.4.0" };
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const TZ = "Europe/Zurich";

// ---------- secret ----------
let SECRET: string | null = null;
async function getSecret(): Promise<string> {
  if (SECRET) return SECRET;
  const { data, error } = await db.from("app_config").select("value").eq("key", "mcp_secret").single();
  if (error) throw error;
  SECRET = data.value as string;
  return SECRET;
}

// ---------- dates ----------
function today(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date());
}
function addDays(d: string, n: number): string {
  const dt = new Date(d + "T12:00:00Z");
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86400000);
}
function resolveDate(s: unknown): string | null | undefined {
  if (s === undefined) return undefined;
  if (s === null || s === "") return null;
  const str = String(s).trim();
  const l = str.toLowerCase();
  const t = today();
  if (l === "today") return t;
  if (l === "tomorrow") return addDays(t, 1);
  if (l === "yesterday") return addDays(t, -1);
  const m = l.match(/^([+-]\d+)d?$/);
  if (m) return addDays(t, parseInt(m[1]));
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  throw new Error(`Bad date "${str}". Use YYYY-MM-DD, today, tomorrow, yesterday or +N / -N days.`);
}

// ---------- areas ----------
type Area = { id: string; name: string; status_note: string | null; status_updated_at: string | null; sort_order: number; archived: boolean };
async function loadAreas(): Promise<Area[]> {
  const { data, error } = await db.from("areas").select("*").order("sort_order");
  if (error) throw error;
  return data as Area[];
}
async function areaId(name: unknown): Promise<string | null | undefined> {
  if (name === undefined) return undefined;
  if (name === null || name === "") return null;
  const all = await loadAreas();
  const n = String(name).toLowerCase().trim();
  const exact = all.find((a) => a.name.toLowerCase() === n);
  if (exact) return exact.id;
  const part = all.filter((a) => a.name.toLowerCase().includes(n));
  if (part.length === 1) return part[0].id;
  throw new Error(`Unknown or ambiguous area "${name}". Areas: ${all.map((a) => a.name).join(", ")}`);
}
async function areaNames(): Promise<Map<string, string>> {
  return new Map((await loadAreas()).map((a) => [a.id, a.name]));
}
// deno-lint-ignore no-explicit-any
function named(rows: any[], names: Map<string, string>) {
  return rows.map(({ area_id, ...r }) => ({ ...r, area: area_id ? names.get(area_id) ?? null : null }));
}
// deno-lint-ignore no-explicit-any
function clean(o: Record<string, any>) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

// ---------- tool implementations ----------
// deno-lint-ignore no-explicit-any
type Args = Record<string, any>;

async function getToday(_a: Args) {
  const t = today(), week = addDays(t, 7), month = addDays(t, 30);
  const names = await areaNames();
  const [tasksR, unseenR, todayR, expR] = await Promise.all([
    db.from("tasks").select("id,title,kind,owner,waiting_on,due_date,deadline,asked_on,area_id,notes,created_at").is("done_at", null),
    db.from("records").select("id,title,type,occurred_on,area_id,summary,link,created_at")
      .is("seen_at", null).neq("type", "training").order("created_at", { ascending: false }).limit(40),
    db.from("records").select("id,title,type,occurred_on,area_id,summary")
      .in("type", ["appointment", "training"]).eq("occurred_on", t),
    db.from("records").select("id,title,type,expires_on,area_id,amount,currency,renewal_handled_for")
      .not("expires_on", "is", null).gte("expires_on", t).lte("expires_on", month).order("expires_on"),
  ]);
  for (const r of [tasksR, unseenR, todayR, expR]) if (r.error) throw r.error;

  // subscriptions/memberships stay hidden until they're within a month
  const subAreas = new Set([...names.entries()].filter(([, n]) => /subscription|membership/i.test(String(n))).map(([id]) => id));
  const tasks = named(tasksR.data!.filter((x: Args) => !(subAreas.has(x.area_id) && x.due_date && x.due_date > month)), names);
  const byDue = (a: Args, b: Args) => (a.due_date ?? "9999").localeCompare(b.due_date ?? "9999");
  const todos = tasks.filter((x) => x.kind === "todo");
  // renewals Josh ticked as handled stay hidden until expires_on moves to the next renewal
  const exp = named(expR.data!.filter((r: Args) => r.renewal_handled_for !== r.expires_on), names)
    .map(({ renewal_handled_for: _h, ...r }) => r);

  let stats: unknown;
  try {
    const r = await refreshStats(db);
    stats = { ...(await statsSummary(db)), ...(r.error ? { refresh_error: r.error } : {}) };
  } catch (e) {
    stats = { error: e instanceof Error ? e.message : String(e) };
  }

  return {
    date: t,
    stats,
    know_now: [
      ...named(todayR.data!, names),
      ...exp.filter((r) => r.expires_on === t).map((r) => ({ ...r, note: "expires today" })),
    ],
    do_now: todos.filter((x) => x.due_date && x.due_date <= t).sort(byDue)
      .map((x) => ({ ...x, days_overdue: Math.max(0, daysBetween(x.due_date, t)) })),
    do_next: todos.filter((x) => x.due_date && x.due_date > t && x.due_date <= week).sort(byDue),
    anytime: todos.filter((x) => !x.due_date),
    later_count: todos.filter((x) => x.due_date && x.due_date > week).length,
    waiting_on_me: tasks.filter((x) => x.kind === "waiting_on_me").sort(byDue)
      .map((x) => ({ ...x, overdue: !!x.due_date && x.due_date < t })),
    waiting_on_others: tasks.filter((x) => x.kind === "waiting_on_others").sort(byDue)
      .map((x) => ({
        ...x,
        expect_by: x.due_date,
        days_late: x.due_date && x.due_date < t ? daysBetween(x.due_date, t) : 0,
        status: x.due_date && x.due_date < t ? "late" : "ok",
      })),
    happened: named(unseenR.data!, names),
    renewals_30d: exp.filter((r) => r.expires_on > t),
  };
}

async function addTask(a: Args) {
  if (!a.title) throw new Error("title is required");
  const kind = a.kind ?? "todo";
  let due = resolveDate(a.due_date);
  if (kind === "waiting_on_others" && !due) due = addDays(today(), 7); // ~5 working days
  // dedupe: same open title
  const { data: dup } = await db.from("tasks").select("id,title,kind,due_date").is("done_at", null).ilike("title", a.title);
  if (dup && dup.length) return { already_exists: true, task: dup[0] };
  const row = clean({
    title: a.title, kind, owner: a.owner, waiting_on: a.waiting_on, due_date: due,
    deadline: resolveDate(a.deadline), asked_on: resolveDate(a.asked_on) ?? (kind === "waiting_on_others" ? today() : undefined),
    area_id: await areaId(a.area), notes: a.notes, source_record_id: a.source_record_id,
  });
  const { data, error } = await db.from("tasks").insert(row).select().single();
  if (error) throw error;
  return { created: true, task: data };
}

async function updateTask(a: Args) {
  if (!a.id) throw new Error("id is required");
  const row: Args = clean({
    title: a.title, kind: a.kind, owner: a.owner, waiting_on: a.waiting_on,
    due_date: resolveDate(a.due_date), deadline: resolveDate(a.deadline), asked_on: resolveDate(a.asked_on),
    area_id: await areaId(a.area), notes: a.notes,
    source_record_id: a.source_record_id,
  });
  if (a.done === true) row.done_at = new Date().toISOString();
  if (a.done === false) row.done_at = null;
  if (!Object.keys(row).length) throw new Error("nothing to update");
  const { data, error } = await db.from("tasks").update(row).eq("id", a.id).select().single();
  if (error) throw error;
  return { updated: true, task: data };
}

async function listTasks(a: Args) {
  const names = await areaNames();
  let q = db.from("tasks").select("*").order("due_date", { ascending: true, nullsFirst: false }).limit(a.limit ?? 100);
  if (!a.include_done) q = q.is("done_at", null);
  if (a.kind) q = q.eq("kind", a.kind);
  if (a.owner) q = q.eq("owner", a.owner);
  const aid = await areaId(a.area);
  if (aid) q = q.eq("area_id", aid);
  if (a.query) q = q.ilike("title", `%${a.query}%`);
  const { data, error } = await q;
  if (error) throw error;
  return { tasks: named(data!, names) };
}

async function fileRecord(a: Args) {
  if (!a.title) throw new Error("title is required");
  if (a.message_id) {
    const { data: dup } = await db.from("records").select("id,title,occurred_on").eq("message_id", a.message_id).limit(1);
    if (dup && dup.length) return { already_filed: true, record: dup[0] };
  }
  if (a.link) {
    const { data: dup } = await db.from("records").select("id,title,occurred_on").eq("link", a.link).limit(1);
    if (dup && dup.length) return { already_filed: true, record: dup[0] };
  }
  const row = clean({
    title: a.title, type: a.type, occurred_on: resolveDate(a.occurred_on) ?? undefined,
    area_id: await areaId(a.area), summary: a.summary, details: a.details, people: a.people,
    thread: a.thread, link: a.link, message_id: a.message_id, reference: a.reference, amount: a.amount, currency: a.currency,
    expires_on: resolveDate(a.expires_on), seen_at: a.mark_seen ? new Date().toISOString() : undefined,
  });
  const { data, error } = await db.from("records").insert(row).select("id,title,type,occurred_on,expires_on").single();
  if (error) throw error;
  return { filed: true, record: data };
}

async function updateRecord(a: Args) {
  if (!a.id) throw new Error("id is required");
  const row = clean({
    title: a.title, type: a.type, occurred_on: resolveDate(a.occurred_on) ?? undefined,
    area_id: await areaId(a.area), summary: a.summary, details: a.details, people: a.people,
    thread: a.thread, link: a.link, message_id: a.message_id, reference: a.reference, amount: a.amount, currency: a.currency,
    expires_on: resolveDate(a.expires_on),
  });
  if (!Object.keys(row).length) throw new Error("nothing to update");
  const { data, error } = await db.from("records").update(row).eq("id", a.id).select().single();
  if (error) throw error;
  const { search: _s, ...rest } = data;
  return { updated: true, record: rest };
}

const REC_COLS = "id,title,type,occurred_on,area_id,summary,details,people,thread,link,message_id,reference,amount,currency,expires_on,seen_at";

async function findRecords(a: Args) {
  const names = await areaNames();
  const limit = Math.min(a.limit ?? 20, 100);
  const aid = await areaId(a.area);
  const from = resolveDate(a.from), to = resolveDate(a.to);
  // deno-lint-ignore no-explicit-any
  const base = () => {
    let q = db.from("records").select(REC_COLS).order("occurred_on", { ascending: false }).limit(limit);
    if (aid) q = q.eq("area_id", aid);
    if (a.type) q = q.eq("type", a.type);
    if (from) q = q.gte("occurred_on", from);
    if (to) q = q.lte("occurred_on", to);
    return q;
  };
  let records: Args[] = [];
  let mode = "list";
  if (a.query) {
    mode = "fulltext";
    const r = await base().textSearch("search", a.query, { type: "websearch", config: "simple" });
    if (r.error) throw r.error;
    records = r.data!;
    if (!records.length) {
      mode = "partial";
      const words = String(a.query).replace(/[,()%*."']/g, " ").split(/\s+/).filter((w) => w.length > 2);
      if (words.length) {
        const ors = words.flatMap((w) => [`title.ilike.%${w}%`, `summary.ilike.%${w}%`, `details.ilike.%${w}%`]).join(",");
        const r2 = await base().or(ors);
        if (r2.error) throw r2.error;
        records = r2.data!;
      }
    }
  } else {
    const r = await base();
    if (r.error) throw r.error;
    records = r.data!;
  }
  // also surface matching tasks for a query
  let tasks: Args[] = [];
  if (a.query) {
    const w = String(a.query).replace(/[,()%*."']/g, " ").trim();
    const r = await db.from("tasks").select("id,title,kind,owner,due_date,area_id,done_at,notes")
      .ilike("title", `%${w}%`).limit(10);
    if (!r.error) tasks = named(r.data!, names);
  }
  return { mode, records: named(records, names), tasks };
}

async function markSeen(a: Args) {
  const now = new Date().toISOString();
  let q = db.from("records").update({ seen_at: now }).is("seen_at", null);
  if (a.ids && a.ids.length) q = q.in("id", a.ids);
  else if (!a.all) throw new Error("pass ids, or all: true");
  const { data, error } = await q.select("id");
  if (error) throw error;
  return { marked_seen: data!.length };
}

async function listAreas(_a: Args) {
  const all = await loadAreas();
  const [t, r] = await Promise.all([
    db.from("tasks").select("area_id").is("done_at", null),
    db.from("records").select("area_id"),
  ]);
  const count = (rows: Args[] | null, id: string) => (rows ?? []).filter((x) => x.area_id === id).length;
  return {
    areas: all.filter((x) => !x.archived).map((x) => ({
      name: x.name, status_note: x.status_note, status_updated_at: x.status_updated_at,
      open_tasks: count(t.data, x.id), records: count(r.data, x.id),
    })),
  };
}

async function getArea(a: Args) {
  const id = await areaId(a.area);
  if (!id) throw new Error("area is required");
  const all = await loadAreas();
  const area = all.find((x) => x.id === id)!;
  const [t, r] = await Promise.all([
    db.from("tasks").select("id,title,kind,owner,waiting_on,due_date,notes").eq("area_id", id).is("done_at", null)
      .order("due_date", { ascending: true, nullsFirst: false }),
    db.from("records").select("id,title,type,occurred_on,summary,thread,expires_on,link").eq("area_id", id)
      .order("occurred_on", { ascending: false }).limit(a.limit ?? 25),
  ]);
  if (t.error) throw t.error;
  if (r.error) throw r.error;
  return { area: area.name, status_note: area.status_note, status_updated_at: area.status_updated_at, open_tasks: t.data, recent_records: r.data };
}

async function updateArea(a: Args) {
  if (a.create) {
    if (!a.area) throw new Error("area (name) is required");
    const { data, error } = await db.from("areas").insert(clean({ name: a.area, status_note: a.status_note, sort_order: a.sort_order }))
      .select().single();
    if (error) throw error;
    return { created: true, area: data };
  }
  const id = await areaId(a.area);
  if (!id) throw new Error("area is required");
  const row: Args = clean({ name: a.new_name, sort_order: a.sort_order, archived: a.archived });
  if (a.status_note !== undefined) { row.status_note = a.status_note; row.status_updated_at = new Date().toISOString(); }
  const { data, error } = await db.from("areas").update(row).eq("id", id).select().single();
  if (error) throw error;
  return { updated: true, area: data };
}

async function getStats(a: Args) {
  const r = await refreshStats(db, !!a.refresh);
  return {
    summary: await statsSummary(db),
    days: await recentStats(db, a.days ?? 14),
    ...(r.error ? { refresh_error: r.error } : {}),
  };
}

async function deleteItem(a: Args) {
  if (!a.id || !["task", "record"].includes(a.kind)) throw new Error("kind (task|record) and id are required");
  const table = a.kind === "task" ? "tasks" : "records";
  const { data, error } = await db.from(table).delete().eq("id", a.id).select("id,title");
  if (error) throw error;
  return { deleted: data!.length, item: data![0] ?? null };
}

// ---------- tool definitions ----------
const DATE = { type: "string", description: "YYYY-MM-DD, or today / tomorrow / yesterday / +N / -N (days). Empty string clears it." };
const AREA = { type: "string", description: "Area name (partial match ok, e.g. 'school'). Call list_areas if unsure." };
const KIND = { type: "string", enum: ["todo", "waiting_on_me", "waiting_on_others"] };
const OWNER = { type: "string", enum: ["Josh", "Miriam"] };
const MSGID = { type: "string", description: "The email's internetMessageId, e.g. <abc123@mail.example.com> (from the Outlook search result). Lets Josh open it straight in Apple Mail. Always pass it for emails." };
const RTYPE = { type: "string", enum: ["email", "document", "confirmation", "purchase", "appointment", "meeting", "note", "training"] };

// deno-lint-ignore no-explicit-any
const TOOLS: { name: string; description: string; inputSchema: any; annotations?: any; run: (a: Args) => Promise<unknown> }[] = [
  {
    name: "get_today",
    description:
      "Josh's Today dashboard, all in one call. Sections: stats (latest sleep, HRV, resting HR, form/fitness, weight trend, each vs its 7-day average; from Intervals.icu), know_now (today's appointments/training, things expiring today), do_now (todos due today or overdue), do_next (todos due in the next 7 days), anytime (undated todos), waiting_on_me (someone needs something from Josh), waiting_on_others (Josh is waiting; status 'late' + days_late when past expect_by), happened (new records not yet seen), renewals_30d. Dates are Europe/Zurich.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: getToday,
  },
  {
    name: "add_task",
    description:
      "Add a task. kind: 'todo' = Josh/Miriam has to do it; 'waiting_on_me' = someone asked for something (reply, form, decision); 'waiting_on_others' = waiting for someone else (set waiting_on and due_date = when we expect to hear; defaults to +7 days). Due dates double as reminders, so set them a few days before real deadlines. Skips duplicates of an open task with the same title.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" }, kind: KIND, owner: OWNER,
        waiting_on: { type: "string", description: "Who we're waiting on (for waiting_on_others)" },
        due_date: DATE, area: AREA, notes: { type: "string" },
        deadline: { ...DATE, description: "Hard deadline that costs something if missed (e.g. cancel-by date); due_date stays the reminder" },
        asked_on: { ...DATE, description: "waiting_on_others: day we asked (defaults to today)" },
        source_record_id: { type: "string", description: "Record (e.g. email) this task came from" },
      },
      required: ["title"],
    },
    run: addTask,
  },
  {
    name: "update_task",
    description: "Change a task, or tick it off with done: true (done: false reopens). When a reply arrives for a waiting_on_others task, mark it done.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" }, done: { type: "boolean" }, title: { type: "string" }, kind: KIND, owner: OWNER,
        waiting_on: { type: "string" }, due_date: DATE, area: AREA, notes: { type: "string" }, source_record_id: { type: "string" },
        deadline: DATE, asked_on: DATE,
      },
      required: ["id"],
    },
    run: updateTask,
  },
  {
    name: "list_tasks",
    description: "List tasks, open by default. Filter by kind, owner, area or a title search.",
    inputSchema: {
      type: "object",
      properties: { kind: KIND, owner: OWNER, area: AREA, query: { type: "string" }, include_done: { type: "boolean" }, limit: { type: "integer" } },
    },
    annotations: { readOnlyHint: true },
    run: listTasks,
  },
  {
    name: "file_record",
    description:
      "File something worth keeping: an email, purchase, confirmation, appointment, meeting recap, note or today's training. This is the repository behind questions like 'when did I buy X?', so always give a clear title, the real date it happened (occurred_on), the area and a 1–3 sentence English summary. Use expires_on for renewals, passes and warranties; when a renewal has gone through, update the existing record's expires_on to the next renewal date instead of filing a duplicate. Skips duplicates by link. New records show under 'happened' until marked seen (mark_seen: true to skip that).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" }, type: RTYPE, occurred_on: DATE, area: AREA,
        summary: { type: "string" }, details: { type: "string", description: "Longer text, e.g. a full meeting recap" },
        people: { type: "array", items: { type: "string" } }, thread: { type: "string", description: "Conversation/topic name to group related records" },
        link: { type: "string", description: "Outlook webLink of the email" },
        message_id: MSGID,
        reference: { type: "string", description: "Order no., booking ref, etc." },
        amount: { type: "number" }, currency: { type: "string", description: "Default CHF" }, expires_on: DATE,
        mark_seen: { type: "boolean" },
      },
      required: ["title"],
    },
    run: fileRecord,
  },
  {
    name: "update_record",
    description: "Correct or add to a filed record.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" }, title: { type: "string" }, type: RTYPE, occurred_on: DATE, area: AREA,
        summary: { type: "string" }, details: { type: "string" }, people: { type: "array", items: { type: "string" } },
        thread: { type: "string" }, link: { type: "string" }, message_id: MSGID, reference: { type: "string" },
        amount: { type: "number" }, currency: { type: "string" }, expires_on: DATE,
      },
      required: ["id"],
    },
    run: updateRecord,
  },
  {
    name: "find_records",
    description:
      "Search or browse the repository. With query: full-text search over titles, summaries and details (exact words, any language; falls back to partial matches), plus matching tasks. Without query: newest records, filterable by area, type and date range. If nothing comes back, retry with other wording (e.g. 'iPhone' instead of 'phone', 'Digitec', German terms).",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" }, area: AREA, type: RTYPE, from: DATE, to: DATE, limit: { type: "integer" } },
    },
    annotations: { readOnlyHint: true },
    run: findRecords,
  },
  {
    name: "mark_seen",
    description: "Clear records from 'happened' once Josh has seen them: pass ids, or all: true.",
    inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" } }, all: { type: "boolean" } } },
    run: markSeen,
  },
  {
    name: "list_areas",
    description: "List areas with their 'where we're at' note and counts of open tasks and records.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: listAreas,
  },
  {
    name: "get_area",
    description: "One area's page: status note, open tasks, recent records.",
    inputSchema: { type: "object", properties: { area: AREA, limit: { type: "integer" } }, required: ["area"] },
    annotations: { readOnlyHint: true },
    run: getArea,
  },
  {
    name: "update_area",
    description: "Update an area's 'where we're at' note (keep it to a few short factual lines), rename it, reorder or archive it. create: true adds a new area named `area`.",
    inputSchema: {
      type: "object",
      properties: {
        area: AREA, status_note: { type: "string" }, new_name: { type: "string" },
        sort_order: { type: "integer" }, archived: { type: "boolean" }, create: { type: "boolean" },
      },
      required: ["area"],
    },
    run: updateArea,
  },
  {
    name: "get_stats",
    description: "Josh's health stats from Intervals.icu (fed by his watch): a summary of the latest sleep, HRV, resting HR, form and weight vs 7-day averages, plus the daily rows for the last N days (default 14). refresh: true forces a fresh pull (otherwise refreshed at most every 30 min).",
    inputSchema: { type: "object", properties: { days: { type: "integer" }, refresh: { type: "boolean" } } },
    annotations: { readOnlyHint: true },
    run: getStats,
  },
  {
    name: "delete_item",
    description: "Permanently delete a task or record (only when Josh asks, or to remove a mistake/duplicate you just made). Prefer update_task done: true for finished tasks.",
    inputSchema: { type: "object", properties: { kind: { type: "string", enum: ["task", "record"] }, id: { type: "string" } }, required: ["kind", "id"] },
    annotations: { destructiveHint: true },
    run: deleteItem,
  },
];

// ---------- JSON-RPC / MCP ----------
// deno-lint-ignore no-explicit-any
async function handle(msg: any): Promise<unknown | null> {
  const { id, method, params } = msg ?? {};
  const isNote = id === undefined || id === null;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const err = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

  switch (method) {
    case "initialize": {
      const v = PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[0];
      return ok({
        protocolVersion: v,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER,
        instructions:
          "Josh's personal life-admin system (tasks, records, areas, health stats). get_today answers: how am I doing (stats) / what do I need to know / do now / do next / what's waiting on me / what happened / what am I waiting on. find_records answers 'when did I…' questions. File anything worth keeping with file_record.",
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS.map(({ run: _r, ...t }) => t) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return err(-32602, `Unknown tool: ${params?.name}`);
      try {
        const out = await tool.run(params?.arguments ?? {});
        return ok({ content: [{ type: "text", text: JSON.stringify(out, null, 1) }] });
      } catch (e) {
        const m = e instanceof Error ? e.message : (e as { message?: string })?.message ?? JSON.stringify(e);
        return ok({ content: [{ type: "text", text: `Error: ${m}` }], isError: true });
      }
    }
    default:
      if (isNote) return null; // notifications/initialized etc.
      return err(-32601, `Method not found: ${method}`);
  }
}

Deno.serve(async (req) => {
  const secret = await getSecret();
  const parts = new URL(req.url).pathname.split("/");
  if (!parts.includes(secret)) return new Response("Not found", { status: 404 });

  if (req.method === "GET") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  if (req.method === "DELETE") return new Response(null, { status: 200 });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
  }

  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map(handle))).filter((x) => x !== null);
    return out.length ? Response.json(out) : new Response(null, { status: 202 });
  }
  const res = await handle(body);
  return res === null ? new Response(null, { status: 202 }) : Response.json(res);
});

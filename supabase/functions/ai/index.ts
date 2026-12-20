// Claude-powered helpers for the Life Admin app (Josh only).
// POST { mode: "capture", text }            -> { task }      a sentence turned into a structured task (not saved)
// POST { mode: "ask", question }            -> { answer, record_ids, task_ids }
// POST { mode: "letter", images: [{data, media_type}] } -> { record, tasks }  a photographed letter read and summarised (not saved)
// Saving is done by the app after Josh confirms the preview.
import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const ALLOWED = "joshuatgrant@hotmail.co.uk";
const TZ = "Europe/Zurich";
const FAST = "claude-haiku-5-5";
const SMART = "claude-sonnet-5-5";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// deno-lint-ignore no-explicit-any
type Any = any;

function today(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function nowLine(): string {
  const d = new Date();
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(d);
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" }).format(d);
  return `Today is ${day} (${today()}), ${time} in Zurich.`;
}

// structured JSON reply via output_config.format (works on every current model)
function strict(schema: Any): Any {
  if (schema?.type === "object") {
    const props: Any = {};
    for (const [k, v] of Object.entries(schema.properties ?? {})) props[k] = strict(v);
    return { ...schema, properties: props, required: Object.keys(props), additionalProperties: false };
  }
  if (schema?.type === "array") return { ...schema, items: strict(schema.items) };
  return schema;
}
async function claude(model: string, system: string, content: Any, tool: Any, maxTokens = 1500): Promise<Any> {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) throw new Error("ANTHROPIC_API_KEY is not set in Supabase secrets");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model, max_tokens: maxTokens, system,
      messages: [{ role: "user", content }],
      output_config: { format: { type: "json_schema", schema: strict(tool.input_schema) } },
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`Claude API ${r.status}: ${j?.error?.message ?? "error"}`);
  const text = (j.content ?? []).filter((c: Any) => c.type === "text").map((c: Any) => c.text).join("");
  try { return JSON.parse(text); } catch { throw new Error("Claude returned no structured answer"); }
}

async function areaList(): Promise<string[]> {
  const { data } = await db.from("areas").select("name,archived").order("sort_order");
  return (data ?? []).filter((a: Any) => !a.archived).map((a: Any) => a.name);
}

const DATE = { type: "string", description: "YYYY-MM-DD, or empty string if none" };
const TASK_PROPS = {
  title: { type: "string", description: "Short imperative task title in English, e.g. 'Give John the receipt'. No dates or filler in it." },
  kind: { type: "string", enum: ["todo", "waiting_on_me", "waiting_on_others"],
    description: "todo = Josh/Miriam must do it. waiting_on_me = someone asked Josh/Miriam for a reply, form or decision. waiting_on_others = they're waiting for someone else to reply/deliver." },
  owner: { type: "string", enum: ["Josh", "Miriam"], description: "Whose job it is. Default Josh unless it's clearly Miriam's." },
  waiting_on: { type: "string", description: "For waiting_on_others: who we're waiting on. Else empty." },
  due_date: { ...DATE, description: "When it should be done / when we expect to hear. Resolve relative days ('Wednesday' = the next Wednesday from today, 'tomorrow', 'end of the month'). For waiting_on_others with no date, use today + 7. For a hard deadline, set this 3 days before it (not before today). Empty if no date at all." },
  deadline: { ...DATE, description: "Only a hard cutoff that costs something if missed (cancel by, last day to pay/register/apply). Else empty." },
  time: { type: "string", description: "Time of day if given, as HH:MM ('lunch' = 12:00, 'morning' = 09:00, 'end of day' = 17:00). Else empty." },
  area: { type: "string", description: "Best matching area name from the list, exactly as written, or empty if none fits." },
  notes: { type: "string", description: "Any useful detail from the input not captured elsewhere (amounts, references, places). Empty if nothing." },
};

async function capture(text: string) {
  const areas = await areaList();
  const system = `You turn Josh's quick notes (often dictated, maybe in English, German or Swiss German) into one task for his life-admin app.
${nowLine()} Week starts Monday.
Josh lives in Bubikon, Switzerland with his wife Miriam and daughter Emily. School things are usually Miriam's to chase.
Areas: ${areas.join("; ")}.
Keep the title short and natural; never invent facts.`;
  const t = await claude(FAST, system, [{ type: "text", text }], {
    name: "task", description: "The structured task", input_schema: { type: "object", properties: TASK_PROPS, required: ["title", "kind", "owner", "due_date", "deadline", "time", "area", "waiting_on", "notes"] },
  }, 600);
  if (t.time) t.notes = [t.time ? `At ${t.time}` : "", t.notes].filter(Boolean).join(". ");
  return { task: t };
}

async function ask(question: string) {
  const [recR, taskR, areaR] = await Promise.all([
    db.from("records").select("id,title,type,occurred_on,area_id,summary,reference,amount,currency,expires_on,people,thread").order("occurred_on", { ascending: false }).limit(400),
    db.from("tasks").select("id,title,kind,owner,waiting_on,due_date,deadline,done_at,area_id,notes").order("created_at", { ascending: false }).limit(200),
    db.from("areas").select("id,name"),
  ]);
  const names = new Map((areaR.data ?? []).map((a: Any) => [a.id, a.name]));
  // full details for the best keyword matches
  const hits = await db.rpc("search_records", { q: question, lim: 8 });
  const hitIds = (hits.data ?? []).map((h: Any) => h.id);
  const det = hitIds.length ? await db.from("records").select("id,details,link").in("id", hitIds) : { data: [] };
  const details = new Map((det.data ?? []).map((d: Any) => [d.id, d.details]));
  const recLines = (recR.data ?? []).map((r: Any) => JSON.stringify({
    id: r.id, date: r.occurred_on, type: r.type, area: names.get(r.area_id) ?? null, title: r.title, summary: r.summary,
    ref: r.reference || undefined, amount: r.amount != null ? `${r.currency ?? "CHF"} ${r.amount}` : undefined,
    expires: r.expires_on || undefined, people: r.people?.length ? r.people : undefined, thread: r.thread || undefined,
    details: details.get(r.id) ? String(details.get(r.id)).slice(0, 3000) : undefined,
  }));
  const taskLines = (taskR.data ?? []).map((t: Any) => JSON.stringify({
    id: t.id, title: t.title, kind: t.kind, owner: t.owner, waiting_on: t.waiting_on || undefined, due: t.due_date, deadline: t.deadline || undefined,
    done: t.done_at ? t.done_at.slice(0, 10) : undefined, area: names.get(t.area_id) ?? null, notes: t.notes || undefined,
  }));
  const system = `You answer Josh's questions about his own life admin, using only the records and tasks below (his filed emails, purchases, appointments, notes and to-dos).
${nowLine()}
Answer in 1-3 short sentences, direct and specific (dates as '13 Dec 2026', amounts with currency). If the answer isn't in the data, say so plainly and suggest what he might search for instead. Never guess.
List the ids of the records/tasks your answer is based on.

RECORDS (newest first):
${recLines.join("\n")}

TASKS:
${taskLines.join("\n")}`;
  return await claude(SMART, system, [{ type: "text", text: question }], {
    name: "answer", description: "The answer",
    input_schema: { type: "object", properties: {
      answer: { type: "string" },
      record_ids: { type: "array", items: { type: "string" } },
      task_ids: { type: "array", items: { type: "string" } },
    }, required: ["answer", "record_ids", "task_ids"] },
  }, 1500);
}

async function letter(images: { data: string; media_type: string }[]) {
  if (!images?.length) throw new Error("no images");
  const areas = await areaList();
  const system = `You read photographed letters and documents for Josh (Bubikon, Switzerland; wife Miriam, daughter Emily). They're often in German from the Gemeinde, school, insurers, doctors, banks or shops.
${nowLine()}
Areas: ${areas.join("; ")}.
File it as one record: an English title, the letter's date, a 1-3 sentence English summary of what it says and what it means for Josh, and in details a faithful English rendering of the important content (who it's from, what's asked, amounts, references, deadlines, contact details). Then list only real actions it asks of Josh or Miriam as tasks, with deadlines from the letter. No actions? Empty list. Never invent facts; if something is unreadable, say so in details.`;
  const content: Any[] = images.slice(0, 6).map((im) => ({ type: "image", source: { type: "base64", media_type: im.media_type || "image/jpeg", data: im.data } }));
  content.push({ type: "text", text: "File this." });
  return await claude(SMART, system, content, {
    name: "file", description: "The record and any tasks",
    input_schema: { type: "object", properties: {
      record: { type: "object", properties: {
        title: { type: "string" },
        type: { type: "string", enum: ["document", "confirmation", "purchase", "appointment", "note", "email"] },
        occurred_on: DATE,
        from: { type: "string", description: "Sender organisation or person" },
        area: { type: "string", description: "Best matching area, exactly as written, or empty" },
        summary: { type: "string" },
        details: { type: "string" },
        reference: { type: "string", description: "Reference / customer / invoice number, or empty" },
        amount: { type: "string", description: "Amount as a plain number like 123.45, or empty" },
        currency: { type: "string" },
        expires_on: { ...DATE, description: "Renewal/expiry/validity end date if it's a pass, contract or policy; else empty" },
        language: { type: "string", description: "Language the letter is written in" },
      }, required: ["title", "type", "occurred_on", "from", "area", "summary", "details", "reference", "amount", "currency", "expires_on", "language"] },
      tasks: { type: "array", items: { type: "object", properties: TASK_PROPS, required: ["title", "kind", "owner", "due_date", "deadline", "area", "waiting_on", "notes"] } },
    }, required: ["record", "tasks"] },
  }, 4000);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: CORS });
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: u } = await db.auth.getUser(token);
  if (u?.user?.email?.toLowerCase() !== ALLOWED) return new Response("Forbidden", { status: 403, headers: CORS });
  try {
    const body = await req.json();
    let out: unknown;
    if (body.mode === "capture") out = await capture(String(body.text ?? "").slice(0, 2000));
    else if (body.mode === "ask") out = await ask(String(body.question ?? "").slice(0, 1000));
    else if (body.mode === "letter") out = await letter(body.images);
    else return Response.json({ error: "unknown mode" }, { status: 400, headers: CORS });
    return Response.json(out, { headers: CORS });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500, headers: CORS });
  }
});

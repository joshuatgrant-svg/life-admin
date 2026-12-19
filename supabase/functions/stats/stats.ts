// Health stats: pull daily wellness from Intervals.icu into public.daily_stats,
// and summarise the latest day against the 7-day average.
// deno-lint-ignore-file no-explicit-any
const TZ = "Europe/Zurich";
const STALE_MS = 30 * 60 * 1000;

function today(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function addDays(d: string, n: number): string {
  const dt = new Date(d + "T12:00:00Z");
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}
const r1 = (x: number | null | undefined) => (x == null || Number.isNaN(x) ? null : Math.round(x * 10) / 10);

export async function refreshStats(db: any, force = false): Promise<{ refreshed: boolean; days?: number; error?: string }> {
  const key = Deno.env.get("INTERVALS_API_KEY");
  if (!key) return { refreshed: false, error: "INTERVALS_API_KEY secret not set in Supabase" };
  if (!force) {
    const { data } = await db.from("daily_stats").select("fetched_at").order("fetched_at", { ascending: false }).limit(1);
    if (data?.[0] && Date.now() - Date.parse(data[0].fetched_at) < STALE_MS) return { refreshed: false };
  }
  const athlete = Deno.env.get("INTERVALS_ATHLETE_ID") ?? "0";
  const t = today();
  const res = await fetch(
    `https://intervals.icu/api/v1/athlete/${athlete}/wellness?oldest=${addDays(t, -30)}&newest=${t}`,
    { headers: { Authorization: "Basic " + btoa("API_KEY:" + key), Accept: "application/json" } },
  );
  if (!res.ok) return { refreshed: false, error: `Intervals returned ${res.status}` };
  const rows: any[] = await res.json();
  const now = new Date().toISOString();
  const up = rows.filter((w) => w?.id).map((w) => {
    const ctl = r1(w.ctl), atl = r1(w.atl);
    return {
      date: w.id,
      sleep_h: w.sleepSecs ? r1(w.sleepSecs / 3600) : null,
      sleep_score: w.sleepScore != null ? Math.round(w.sleepScore) : null,
      hrv: r1(w.hrv),
      resting_hr: w.restingHR != null ? Math.round(w.restingHR) : null,
      weight: r1(w.weight),
      ctl, atl,
      form: ctl != null && atl != null ? r1(ctl - atl) : null,
      steps: w.steps != null ? Math.round(w.steps) : null,
      kcal_consumed: w.kcalConsumed != null ? Math.round(w.kcalConsumed) : null,
      raw: w,
      fetched_at: now,
    };
  });
  if (up.length) {
    const { error } = await db.from("daily_stats").upsert(up, { onConflict: "date" });
    if (error) return { refreshed: false, error: error.message };
  }
  return { refreshed: true, days: up.length };
}

type Row = Record<string, any>;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

// higher_is_better: true / false / null (neutral)
function metric(rows: Row[], field: string, unit: string, higherIsBetter: boolean | null, tolerance: number) {
  const latest = rows.find((r) => r[field] != null);
  if (!latest) return null;
  const prev = rows.filter((r) => r.date < latest.date).slice(0, 7).map((r) => r[field]).filter((v) => v != null).map(Number);
  const avg = mean(prev);
  const value = Number(latest[field]);
  let trend: "up" | "down" | "flat" | null = null;
  if (avg != null) trend = Math.abs(value - avg) <= tolerance * Math.max(1, Math.abs(avg)) ? "flat" : value > avg ? "up" : "down";
  const good = trend == null || trend === "flat" || higherIsBetter == null ? null : (trend === "up") === higherIsBetter;
  return { value, unit, date: latest.date, avg7: r1(avg), trend, good };
}

export async function statsSummary(db: any) {
  const t = today();
  const { data, error } = await db.from("daily_stats").select("date,sleep_h,sleep_score,hrv,resting_hr,weight,ctl,atl,form,steps,fetched_at")
    .gte("date", addDays(t, -21)).lte("date", t).order("date", { ascending: false });
  if (error) throw error;
  const rows: Row[] = data ?? [];
  if (!rows.length) return { date: t, available: false };

  const w = rows.filter((r) => r.weight != null);
  const last7 = mean(w.filter((r) => r.date > addDays(t, -7)).map((r) => Number(r.weight)));
  const prev7 = mean(w.filter((r) => r.date <= addDays(t, -7) && r.date > addDays(t, -14)).map((r) => Number(r.weight)));
  const weightChange = last7 != null && prev7 != null ? r1(last7 - prev7) : null;

  const formRow = rows.find((r) => r.form != null);
  return {
    date: t,
    available: true,
    fetched_at: rows[0].fetched_at,
    sleep: metric(rows, "sleep_h", "h", true, 0.05),
    hrv: metric(rows, "hrv", "ms", true, 0.05),
    resting_hr: metric(rows, "resting_hr", "bpm", false, 0.03),
    form: formRow ? { value: Number(formRow.form), fitness: Number(formRow.ctl), fatigue: Number(formRow.atl), date: formRow.date } : null,
    weight: w.length ? { value: Number(w[0].weight), unit: "kg", date: w[0].date, change_7d: weightChange, trend: weightChange == null ? null : weightChange > 0.2 ? "up" : weightChange < -0.2 ? "down" : "flat" } : null,
  };
}

export async function recentStats(db: any, days: number) {
  const t = today();
  const { data, error } = await db.from("daily_stats").select("date,sleep_h,sleep_score,hrv,resting_hr,weight,ctl,atl,form,steps,kcal_consumed")
    .gte("date", addDays(t, -Math.max(1, days) + 1)).order("date", { ascending: false });
  if (error) throw error;
  return data;
}

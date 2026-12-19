// App endpoint: GET -> health stats summary for the signed-in user (Josh only).
// ?refresh=1 forces a fresh pull from Intervals.
import { createClient } from "npm:@supabase/supabase-js@2";
import { recentStats, refreshStats, statsSummary } from "./stats.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const ALLOWED = "joshuatgrant@hotmail.co.uk";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: u } = await db.auth.getUser(token);
  if (u?.user?.email?.toLowerCase() !== ALLOWED) return new Response("Forbidden", { status: 403, headers: CORS });

  const url = new URL(req.url);
  const r = await refreshStats(db, url.searchParams.get("refresh") === "1");
  const body = {
    summary: await statsSummary(db),
    days: url.searchParams.get("days") ? await recentStats(db, Number(url.searchParams.get("days"))) : undefined,
    ...(r.error ? { refresh_error: r.error } : {}),
  };
  return Response.json(body, { headers: CORS });
});

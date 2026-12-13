// Anker-Erinnerungen: läuft alle 5 Minuten (pg_cron) und schickt eine Mitteilung,
// wenn eine Erinnerungszeit erreicht ist UND die Sache heute noch offen ist.
// Mit dem Login-Token der App aufgerufen (?test=1) schickt sie eine Test-Mitteilung.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import webpush from "npm:web-push@3.6.7";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Standard-Erinnerungen. Zeiten in Minuten ab Mitternacht (Berlin). Vor 4 Uhr zählt zum Vortag.
const RULES: Record<string, { at: string; on: boolean }> = {
  morgen: { at: "09:30", on: true },
  katzen: { at: "", on: true },
  essen: { at: "13:30", on: false },
  todos: { at: "12:00", on: false },
  abend: { at: "23:30", on: false },
};
const CAT_DEF: Record<string, string[]> = { "2": ["7:00", "19:00"], "3": ["7:00", "13:00", "19:00"], "4": ["7:00", "11:00", "15:00", "19:00"] };
const WINDOW = 90; // so lange nach der Zeit darf die Erinnerung noch kommen

function berlin(d: Date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return { key: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute };
}
const toMin = (s: string) => { const [h, m] = s.split(":").map(Number); const v = h * 60 + (m || 0); return v < 240 ? v + 1440 : v; };

async function send(userId: string, msg: { title: string; body: string; tag: string }) {
  const { data: subs } = await sb.from("push_subs").select("endpoint, sub").eq("user_id", userId);
  let ok = 0;
  for (const s of subs || []) {
    try {
      await webpush.sendNotification(s.sub, JSON.stringify(msg), { TTL: 3600, urgency: "high" });
      ok++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await sb.from("push_subs").delete().eq("endpoint", s.endpoint);
      else console.error("push", code, String(e));
    }
  }
  return ok;
}

async function checkUser(userId: string) {
  const now = new Date();
  const day = berlin(new Date(now.getTime() - 4 * 3600e3)).key; // Tag wechselt um 4 Uhr
  let min = berlin(now).min; if (min < 240) min += 1440;
  const { data: rows } = await sb.from("anker_docs").select("id, data").eq("user_id", userId)
    .in("id", ["d-" + day, "habits", "cats", "todos", "notify"]);
  const doc = (id: string) => (rows || []).find((r) => r.id === id)?.data || {};
  const d = doc("d-" + day), cats = doc("cats"), todos = doc("todos"), cfg = doc("notify");
  const rule = (k: string) => ({ ...RULES[k], ...((cfg.rules || {})[k] || {}) });
  const due = (at: string) => at && min >= toMin(at) && min < toMin(at) + WINDOW;

  const out: { key: string; title: string; body: string; tag: string }[] = [];
  if (rule("morgen").on && due(rule("morgen").at) && !d.wz)
    out.push({ key: "morgen", title: "Morgenstart", body: "Noch offen. Katzen, Wasser, Zähne reichen als Mini.", tag: "morgen" });
  if (rule("essen").on && due(rule("essen").at) && !d.meal)
    out.push({ key: "essen", title: "Eine echte Mahlzeit", body: "Noch nichts gegessen? Irgendwas essen zählt auch.", tag: "essen" });
  if (rule("abend").on && due(rule("abend").at) && !d.abend)
    out.push({ key: "abend", title: "Abendroutine", body: "Noch offen. Mindestens 3 Sachen reichen.", tag: "abend" });
  if (rule("todos").on && due(rule("todos").at)) {
    const n = (todos.items || []).filter((t: { done?: boolean; due?: string }) => !t.done && t.due === day).length;
    if (n) out.push({ key: "todos", title: "To-dos für heute", body: n === 1 ? "1 To-do ist heute dran." : `${n} To-dos sind heute dran. Eins reicht schon.`, tag: "todos" });
  }
  if (rule("katzen").on) {
    const meals = String(cats.meals || 2);
    const times: string[] = (cats.times && cats.times[meals]) || CAT_DEF[meals] || CAT_DEF["2"];
    const fed: number[] = Array.isArray(d.fed) ? d.fed : [];
    times.forEach((t, i) => {
      // 15 Minuten Luft nach der Fütterungszeit
      const [h, m] = t.split(":").map(Number); const at = `${h}:${(m || 0) + 15}`;
      if (due(at) && !fed.includes(i))
        out.push({ key: "katzen" + i, title: "Katzen füttern", body: `${t} Uhr ist noch nicht abgehakt.`, tag: "katzen" + i });
    });
  }

  let sent = 0;
  for (const m of out) {
    const key = day + ":" + m.key;
    const { error } = await sb.from("push_sent").insert({ user_id: userId, key }); // schon geschickt? dann Fehler
    if (error) continue;
    sent += await send(userId, m);
  }
  return sent;
}

let vapidReady = false;
async function setupVapid() {
  if (vapidReady) return;
  const { data } = await sb.rpc("anker_config");
  webpush.setVapidDetails("https://ankerdashboard.github.io/anker/", data.vapid_public, data.vapid_private);
  vapidReady = true;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    await setupVapid();
    const { data: cfg } = await sb.rpc("anker_config");
    if (req.headers.get("x-anker-cron") === cfg.cron_secret) {
      const { data: users } = await sb.from("push_subs").select("user_id");
      const ids = [...new Set((users || []).map((u) => u.user_id))];
      let sent = 0;
      for (const id of ids) sent += await checkUser(id);
      // alte Einträge aufräumen
      await sb.from("push_sent").delete().lt("sent_at", new Date(Date.now() - 3 * 864e5).toISOString());
      return new Response(JSON.stringify({ users: ids.length, sent }), { headers: { ...cors, "Content-Type": "application/json" } });
    }
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await sb.auth.getUser(jwt);
    if (!u?.user) return new Response("nicht angemeldet", { status: 401, headers: cors });
    const n = await send(u.user.id, { title: "Anker", body: "Mitteilungen funktionieren.", tag: "test" });
    return new Response(JSON.stringify({ sent: n }), { headers: { ...cors, "Content-Type": "application/json" } });
  } catch (e) {
    console.error(e);
    return new Response(JSON.stringify({ error: String(e) }), { status: 500, headers: cors });
  }
});

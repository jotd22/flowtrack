// FLOWTRACK easy endpoint ("flowtrack-sms"): the key travels in the URL so an
// iPhone automation needs only ONE action (Get Contents of URL) and no headers
// or JSON. Accepts the SMS as a raw text/file body, a form field, JSON, or ?text=.
// Forwards to flowtrack-ingest and answers in plain text, ready for an alert.
const TARGET = (Deno.env.get("SUPABASE_URL") ?? "") + "/functions/v1/flowtrack-ingest";
const text = (s: string, status = 200) =>
  new Response(s, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
// Ethiopia time with offset, so messages without a date get the right local time.
const addisNow = () => new Date(Date.now() + 3 * 3600e3).toISOString().replace("Z", "+03:00");

Deno.serve(async (req) => {
  const u = new URL(req.url);
  const key = u.searchParams.get("k") ?? req.headers.get("x-flowtrack-key") ?? "";
  if (key.length < 20) return text("FLOWTRACK: the link is missing your key. Copy it again from Phone setup.", 401);

  const summary = u.searchParams.get("summary");
  if (summary) {
    const r = await fetch(TARGET + "?summary=" + (summary === "week" ? "week" : "today"), { headers: { "x-flowtrack-key": key } });
    const j = await r.json().catch(() => ({}));
    return text(j.message ?? "FLOWTRACK: summary unavailable.", r.status);
  }

  let body = u.searchParams.get("text") ?? "";
  if (req.method === "POST") {
    try {
      const ct = req.headers.get("content-type") ?? "";
      if (ct.includes("multipart/form-data")) {
        const f = await req.formData();
        for (const [, v] of f) { body = typeof v === "string" ? v : await v.text(); if (body.trim()) break; }
      } else if (ct.includes("x-www-form-urlencoded")) {
        const raw = await req.text();
        const p = new URLSearchParams(raw);
        body = p.get("body") ?? p.get("text") ?? "";
        if (!body.trim()) for (const [k, v] of p) { body = v.trim() ? v : k; if (body.trim()) break; }
        if (body.trim().length < 10) { try { body = decodeURIComponent(raw.replace(/\+/g, " ")); } catch { body = raw; } }
      } else if (ct.includes("json")) {
        const raw = await req.text();
        try { const j = JSON.parse(raw); body = typeof j === "string" ? j : String(j.body ?? j.text ?? j.message ?? j.content ?? raw); }
        catch { body = raw; }
      } else body = await req.text();
    } catch { return text("FLOWTRACK: could not read the message.", 400); }
  }
  body = body.trim();
  if (body.length < 10) return text("FLOWTRACK: no message text arrived. In the automation, set Request Body to File and choose Shortcut Input → Content.", 400);

  const r = await fetch(TARGET, {
    method: "POST",
    headers: { "x-flowtrack-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({ body, device_time: addisNow(), sender: u.searchParams.get("from") }),
  });
  const j = await r.json().catch(() => ({}));
  return text(j.message ?? "FLOWTRACK: server did not answer — paste the SMS into FLOWTRACK later.", r.status);
});

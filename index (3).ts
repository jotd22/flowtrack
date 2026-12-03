// FLOWTRACK SMS endpoint ("flowtrack-ingest").
//
// POST  {body, sender?, device_time?} + header x-flowtrack-key
//       1. stores the original SMS once in flowtrack.sms_inbox (idempotent)
//       2. records it in the ledger straight away (same engine as the website)
//       3. answers {status, message}; `message` becomes the iPhone alert
// GET   ?summary=today|week + header x-flowtrack-key  -> evening summary alert
import "./engine.ts";
import { makeRpc, processInbox } from "./process.ts";

// deno-lint-ignore no-explicit-any
const G = globalThis as any;
const P = G.FTParser, Core = G.FTCore;
const rpc = makeRpc(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
const money = (n: unknown) =>
  n == null ? "—" : Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const keyOf = (req: Request) =>
  req.headers.get("x-flowtrack-key") ?? (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");

async function summary(key: string, period: string) {
  const s = await rpc("flowtrack_summary", { p_key: key, p_period: period });
  if (s.status === "unauthorized") return json({ status: "unauthorized", message: "FLOWTRACK: key not accepted." }, 401);
  // Opportunistic: record anything still waiting (e.g. after an outage).
  if (Number(s.not_imported)) await processInbox(rpc, Core).catch(() => {});
  const label = period === "week" ? "this week" : "today";
  const message = Number(s.count) === 0
    ? `FLOWTRACK ${label}: no bank messages received.`
    : `FLOWTRACK ${label}: ${s.count} message${Number(s.count) === 1 ? "" : "s"} · in ${money(s.money_in)} · out ${money(s.money_out)} ETB` +
      (Number(s.charges) ? ` (fees ${money(s.charges)})` : "") +
      (Number(s.to_review) ? ` · ${s.to_review} to review` : "") +
      ". Totals include moves between your own accounts; open FLOWTRACK for exact income and spending.";
  return json({ ...s, message });
}

Deno.serve(async (req) => {
  const key = keyOf(req);
  if (!key || key.length < 20) return json({ status: "unauthorized", message: "FLOWTRACK: missing or invalid key." }, 401);
  try {
    if (req.method === "GET") {
      return await summary(key, new URL(req.url).searchParams.get("summary") === "week" ? "week" : "today");
    }
    if (req.method !== "POST") return json({ status: "error", message: "Use POST or GET." }, 405);

    let body = "", sender: string | null = null, deviceTime: string | null = null;
    try {
      const ct = req.headers.get("content-type") ?? "";
      if (ct.includes("json")) {
        const j = await req.json();
        body = String(j.body ?? j.text ?? j.message ?? "");
        sender = j.sender != null && j.sender !== "" ? String(j.sender) : null;
        deviceTime = j.device_time != null && j.device_time !== "" ? String(j.device_time) : null;
      } else if (ct.includes("form")) {
        const f = await req.formData();
        body = String(f.get("body") ?? "");
        sender = f.get("sender") ? String(f.get("sender")) : null;
        deviceTime = f.get("device_time") ? String(f.get("device_time")) : null;
      } else body = await req.text();
    } catch {
      return json({ status: "error", message: "FLOWTRACK: could not read the request." }, 400);
    }
    body = body.replace(/^@@[^\n]*\n/, "").replace(/\n-{3,}\s*$/, "").trim();
    if (body.length > 4000) return json({ status: "error", message: "FLOWTRACK: message too long." }, 413);

    // deno-lint-ignore no-explicit-any
    let p: any = null;
    try { p = P.parseMessage(body, { receivedAt: deviceTime || new Date().toISOString() }); } catch { /* stored regardless */ }
    const preview = p ? {
      provider: p.providerName, direction: p.direction, amount: p.amount, total: p.total, charges: p.chargesTotal || 0,
      currency: p.currency, counterparty: p.counterparty?.name ?? null, reference: p.reference, balance: p.balanceAfter,
      category: p.categoryHint, intermediary: p.originalSenderKnown === false, confidence: p.confidence,
    } : null;

    const r = await rpc("flowtrack_ingest", { p_key: key, p_body: body, p_sender: sender, p_device_time: deviceTime, p_preview: preview });
    if (r.status === "unauthorized") return json({ status: "unauthorized", message: "FLOWTRACK: key not accepted. Copy your link again from Phone setup." }, 401);
    if (r.status === "empty") return json({ status: "empty", message: "FLOWTRACK: empty message ignored." }, 400);
    if (r.status === "duplicate") return json({ status: "duplicate", message: "FLOWTRACK: already recorded." });

    // Record it in the ledger now; the alert describes what was recorded.
    let message = "";
    try {
      const done = await processInbox(rpc, Core);
      message = done.results[String(r.id)]?.text ?? "";
    } catch (e) { console.error("process failed", (e as Error).message); }
    if (!message) {
      const amt = preview && preview.amount != null ? `${preview.direction === "in" ? "+" : "−"}${money(preview.amount)} ${preview.currency}` : "amount to review";
      message = `FLOWTRACK ${preview?.provider ?? "message"}: ${amt} received — it will appear in FLOWTRACK shortly.`;
    }
    return json({ status: r.status, id: r.id ?? null, message });
  } catch (e) {
    console.error("ingest failed", (e as Error).message);
    return json({ status: "error", message: "FLOWTRACK: server error — not saved. The SMS is still in Messages; paste it into FLOWTRACK later." }, 500);
  }
});

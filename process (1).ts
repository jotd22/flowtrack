// Server-side processing: turns pending SMS in flowtrack.sms_inbox into ledger
// records in flowtrack.docs using the SAME engine as the website (core.js).
// One processor at a time (60-second lease); whoever holds it drains the queue.
// deno-lint-ignore-file no-explicit-any

type Rpc = (fn: string, args?: Record<string, unknown>) => Promise<any>;

export function makeRpc(url: string, serviceKey: string): Rpc {
  return async (fn, args = {}) => {
    const r = await fetch(`${url}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${fn} failed (${r.status}): ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
}

/** Memory store with the interface core.js expects; remembers what changed. */
function memStore(docs: { id: string; body: any }[]) {
  const mem = new Map<string, any>(docs.map((d) => [d.id, d.body]));
  const dirty = new Set<string>();
  const clone = (v: any) => JSON.parse(JSON.stringify(v));
  return {
    mem, dirty,
    get: (id: string) => (mem.has(id) ? clone(mem.get(id)) : undefined),
    list: (p: string) => [...mem.entries()].filter(([k]) => k.startsWith(p)).map(([, v]) => v),
    put: (id: string, body: any) => { mem.set(id, clone(body)); dirty.add(id); },
    del: (id: string) => { mem.delete(id); dirty.add(id); },
  };
}

export type RowResult = { status: string; txId?: string; text?: string };

/** Drains the inbox. Returns per-inbox-row results (for the phone alert). */
export async function processInbox(rpc: Rpc, Core: any): Promise<{ locked: boolean; rows: number; results: Record<string, RowResult> }> {
  const results: Record<string, RowResult> = {};
  const got = await rpc("flowtrack_proc_lock");
  if (!got) return { locked: true, rows: 0, results };
  let total = 0, added = 0, dup = 0;
  try {
    for (let round = 0; round < 5; round++) {
      const rows: any[] = await rpc("flowtrack_inbox_pending", { p_limit: 100 });
      if (!rows || !rows.length) break;
      const all = await rpc("flowtrack_docs_since", { p_since: null });
      const store = memStore(all.docs || []);
      const core = new Core(store, { now: () => new Date() });
      for (const row of rows) {
        let r: any;
        try { r = core.ingest(String(row.body), { method: "shortcut-live", receivedAt: row.time }); }
        catch (e) { r = { status: "error", reason: String((e as Error).message || e) }; }
        total++;
        if (r.status === "added") added++; else if (r.status === "duplicate") dup++;
        results[String(row.id)] = { status: r.status, txId: r.txId, text: describe(core, r) };
      }
      const st = core.settings();
      const last = st.lastImport || {};
      last["shortcut-live"] = { at: new Date().toISOString(), added, dup };
      core.saveSettings({ lastImport: last });
      const put = [...store.dirty].filter((id) => store.mem.has(id)).map((id) => ({ id, body: store.mem.get(id) }));
      const del = [...store.dirty].filter((id) => !store.mem.has(id));
      for (let i = 0; i < put.length; i += 300) await rpc("flowtrack_docs_write", { p_put: put.slice(i, i + 300), p_del: i === 0 ? del : [] });
      if (!put.length && del.length) await rpc("flowtrack_docs_write", { p_put: [], p_del: del });
      await rpc("flowtrack_inbox_mark", { p_ids: rows.map((x) => x.id) });
    }
  } finally {
    await rpc("flowtrack_proc_unlock", { p_result: { at: new Date().toISOString(), processed: total, added, duplicates: dup } }).catch(() => {});
  }
  return { locked: false, rows: total, results };
}

const money = (n: number | null | undefined) =>
  n == null ? "amount missing" : Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** One-line alert text from the recorded transaction. */
function describe(core: any, r: any): string {
  if (r.status === "duplicate") return "FLOWTRACK: already recorded.";
  if (r.status === "unrecognised") return "FLOWTRACK: message saved but not recognised as a transaction — check Integrations.";
  if (r.status !== "added" || !r.txId) return "FLOWTRACK: message saved; it will be recorded shortly.";
  const tx = core.tx(r.txId);
  if (!tx) return "FLOWTRACK: recorded.";
  const ac = core.account(tx.accountId);
  const sign = tx.direction === "in" ? "+" : "−";
  const who = core.contactName(tx);
  let s = `FLOWTRACK ${ac ? ac.name : tx.providerName}: ${tx.amount == null ? "amount missing" : sign + money(tx.amount) + " " + tx.currency}`;
  if (who && who !== "—") {
    if (/^(From|To) /.test(who)) s += " " + who.charAt(0).toLowerCase() + who.slice(1);
    else if (/^Unknown/.test(who)) s += " · " + who.charAt(0).toLowerCase() + who.slice(1);
    else s += (tx.direction === "in" ? " from " : " to ") + who;
  }
  if (tx.chargesTotal) s += ` · fees ${money(tx.chargesTotal)}`;
  if (tx.type === "transfer") s += " · internal transfer (not income/expense)";
  else if (tx.category) s += ` · ${tx.category}`;
  if (tx.balanceAfter != null) s += ` · balance ${money(tx.balanceAfter)}`;
  if (tx.status === "review") {
    const reasons = core.reviewReasons(tx).map((x: any) => x.label);
    s += ` · needs review${reasons.length ? ": " + reasons[0] : ""}`;
  }
  return s;
}

// FLOWTRACK website API ("flowtrack-api").
// Password login -> session token; the website reads and writes its ledger
// documents through here. All data stays in the private `flowtrack` schema.
//
//   GET  /state                 {has_password}
//   POST /password {key, password}   set or reset the password (needs the phone key)
//   POST /login {password}      -> {token}
//   POST /logout
//   GET  /docs?since=ISO        -> {now, docs:[{id, body, deleted, updated_at}]}
//   POST /docs {put:[{id,body}], del:[id]}
//   POST /process               record any pending SMS now
//   GET  /status                inbox / processing status
//   POST /key {key}             replace the phone key (website generates it)
import "./engine.ts";
import { makeRpc, processInbox } from "./process.ts";

// deno-lint-ignore no-explicit-any
const Core = (globalThis as any).FTCore;
const rpc = makeRpc(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const ALLOWED = [/^https:\/\/jotd22\.github\.io$/, /^http:\/\/localhost(:\d+)?$/, /^http:\/\/127\.0\.0\.1(:\d+)?$/];

function cors(req: Request): Record<string, string> {
  const o = req.headers.get("origin") ?? "";
  return ALLOWED.some((re) => re.test(o))
    ? { "Access-Control-Allow-Origin": o, "Access-Control-Allow-Headers": "authorization, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Max-Age": "600", Vary: "Origin" }
    : { Vary: "Origin" };
}

Deno.serve(async (req) => {
  const h = cors(req);
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...h, "Content-Type": "application/json" } });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });

  const path = new URL(req.url).pathname.replace(/^.*\/flowtrack-api/, "") || "/";
  const body = async () => { try { return await req.json(); } catch { return {}; } };
  try {
    if (req.method === "GET" && path === "/state") return json(await rpc("flowtrack_auth_state"));
    if (req.method === "POST" && path === "/password") {
      const b = await body();
      return json(await rpc("flowtrack_auth_set_password", { p_key: String(b.key ?? "").trim(), p_password: String(b.password ?? "") }));
    }
    if (req.method === "POST" && path === "/login") {
      const b = await body();
      const r = await rpc("flowtrack_auth_login", { p_password: String(b.password ?? ""), p_user_agent: req.headers.get("user-agent") ?? "" });
      return json(r, r.status === "ok" ? 200 : r.status === "locked" ? 429 : 401);
    }

    // Everything below needs a session.
    const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!token.startsWith("fts_") || !(await rpc("flowtrack_auth_check", { p_token: token }))) {
      return json({ status: "signed_out" }, 401);
    }
    if (req.method === "POST" && path === "/logout") { await rpc("flowtrack_auth_logout", { p_token: token }); return json({ status: "ok" }); }
    if (req.method === "GET" && path === "/docs") {
      const since = new URL(req.url).searchParams.get("since");
      return json(await rpc("flowtrack_docs_since", { p_since: since && !isNaN(Date.parse(since)) ? since : null }));
    }
    if (req.method === "POST" && path === "/docs") {
      const b = await body();
      const put = Array.isArray(b.put) ? b.put : [], del = Array.isArray(b.del) ? b.del : [];
      if (put.length > 500 || del.length > 500) return json({ status: "too_many", message: "Send at most 500 documents per request." }, 413);
      return json(await rpc("flowtrack_docs_write", { p_put: put, p_del: del }));
    }
    if (req.method === "POST" && path === "/process") {
      const r = await processInbox(rpc, Core);
      return json({ status: "ok", locked: r.locked, processed: r.rows });
    }
    if (req.method === "GET" && path === "/status") return json(await rpc("flowtrack_status"));
    if (req.method === "POST" && path === "/key") {
      const b = await body();
      return json(await rpc("flowtrack_key_replace", { p_new_key: String(b.key ?? "") }));
    }
    return json({ status: "not_found" }, 404);
  } catch (e) {
    console.error(path, (e as Error).message);
    return json({ status: "error", message: "Server error. Your data is safe; try again in a moment." }, 500);
  }
});

// 2026-10-23 新API鍵移行：新形式の鍵を優先し、無ければ旧鍵（移行期間の保険・旧鍵の無効化前に外す）
function __newKey(env: string, name: string): string { try { return (JSON.parse(Deno.env.get(env) || "{}") as Record<string, string>)[name] || ""; } catch { return ""; } }
console.log("[keymig]", __newKey("SUPABASE_SECRET_KEYS", "edge") ? "secret" : "legacy");
// ============================================================
// payment-reconcile-monitor : 消し込みの安全網（webhook落ち対策・誤催促の最後の砦）
// 2026-09-16 / 全店全種別の"未払い(square_order_id有)"をSquareで照合し、
//   既にSquareで払われているのにDB未払いのもの(=webhook見逃し)を検出→DB paid化+Slack通知。
//   webhookが主（払った瞬間）、これは保険（毎時）。差分0なら静か＝webhook正常の証明も兼ねる。
// ============================================================
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = (__newKey("SUPABASE_SECRET_KEYS", "edge") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))!;
const SQ = Deno.env.get("SQUARE_ACCESS_TOKEN") || "";
const CRON_SECRET = Deno.env.get("CRON_SECRET") || "";
const SLACK_TOKEN = Deno.env.get("SLACK_BOT_TOKEN") || "";
const SLACK_CH = Deno.env.get("SLACK_DEV_CHANNEL") || "C07B5G3PV7C"; // #handyman_development
const BT_URL = Deno.env.get("BT_URL") || "";
const BT_KEY = Deno.env.get("BT_SERVICE_KEY") || "";

async function sbGet(u: string, k: string, q: string): Promise<any[]> {
  const r = await fetch(`${u}/rest/v1/${q}`, { headers: { apikey: k, Authorization: `Bearer ${k}` } });
  if (!r.ok) { console.error("GET", q, await r.text()); return []; }
  return await r.json();
}
async function sbPatch(u: string, k: string, q: string, data: unknown) {
  const r = await fetch(`${u}/rest/v1/${q}`, { method: "PATCH", headers: { apikey: k, Authorization: `Bearer ${k}`, "content-type": "application/json", Prefer: "return=minimal" }, body: JSON.stringify(data) });
  if (!r.ok) console.error("PATCH", q, await r.text());
}
// 2026-10-14: Square 照会の失敗(401等)を黙って「未払い」扱いにしていた→件数と最後のstatusだけ数えて既存ログ1行に出す（判定・書込は不変）
let sqErr = 0;
let sqLast = "";
// ★2026-12-26 支払い済みの判定：tender（支払いの試み）が有るだけでは済みにしない。失敗・取消・仮押さえのカードにも tender が付くため、
//   注文が COMPLETED でなければ、tender ごとの決済が COMPLETED で、返金を引いた合計が請求額に届いた時だけ済み。確かめられない時は未払いのまま
async function squareOrderPaid(o: any, token: string): Promise<boolean> {
  if (!o || o.state === "CANCELED") return false;
  if (o.state === "COMPLETED") return true;
  const total = Number(o.total_money?.amount || 0);
  const tenders: any[] = Array.isArray(o.tenders) ? o.tenders : [];
  if (total <= 0 || !tenders.length) return false;
  let got = 0;
  for (const t of tenders) {
    const pid = String(t?.payment_id || t?.id || "");
    if (!pid) continue;
    const r = await fetch(`https://connect.squareup.com/v2/payments/${encodeURIComponent(pid)}`, { headers: { Authorization: `Bearer ${token}`, "Square-Version": "2024-06-04" } });
    if (!r.ok) throw new Error(`square payment ${r.status}`);
    const p = (await r.json())?.payment;
    if (p?.status === "COMPLETED") got += Number(p.total_money?.amount || 0) - Number(p.refunded_money?.amount || 0);
  }
  return got >= total;
}
async function squarePaid(orderId: string): Promise<boolean> {
  if (!SQ || !orderId) return false;
  try {
    const r = await fetch(`https://connect.squareup.com/v2/orders/${orderId}`, { headers: { Authorization: `Bearer ${SQ}`, "Square-Version": "2024-01-18" } });
    if (!r.ok) { sqErr++; sqLast = String(r.status); return false; }
    const o = (await r.json())?.order || {};
    return await squareOrderPaid(o, SQ);
  } catch (e) { sqErr++; sqLast = String((e as Error)?.message || "fetch_error").slice(0, 60); return false; }
}
async function notifySlack(text: string) {
  if (!SLACK_TOKEN || !SLACK_CH) return;
  try { await fetch("https://slack.com/api/chat.postMessage", { method: "POST", headers: { "content-type": "application/json; charset=utf-8", Authorization: `Bearer ${SLACK_TOKEN}` }, body: JSON.stringify({ channel: SLACK_CH, text }) }); } catch (_) {}
}

// ★2026-12-26 nosh「再発防止」：済みの印があるのに、Squareに完了した入金が見つからない予約を1日1回（日本時間9時台）探す。
//   対象はまだ返却前のじゃらん決済。見つけたら「経理の確認待ち」ページの表 acct_review_items に1件ずつ載せるだけ（印は変えない・お客様への連絡もしない）。
//   後から入金を確かめられた分は自動で片付ける。照会に失敗した時は「入金なし」と決めつけず、確認できなかったことを1件載せる。
const BY_HAND = /現金|現地決済完了|振込|手動決済|手動(で)?paid化/; // スタッフが受け取りを記録した分
const AUDIT_REF = "issue:paid-check-";
async function sqJson(path: string, body?: unknown): Promise<any> {
  const r = await fetch(`https://connect.squareup.com/v2/${path}`, { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${SQ}`, "content-type": "application/json", "Square-Version": "2024-06-04" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`square ${path.split("?")[0].slice(0, 30)} ${r.status}`);
  return await r.json();
}
// 予約番号が入った注文を探す（リンクの作り直し・手元のカード決済は、控えの注文と別の注文に入金される）
async function ordersByResv(rids: string[]): Promise<Map<string, any[]>> {
  const out = new Map<string, any[]>(rids.map((x) => [x, []]));
  if (!rids.length) return out;
  const locs = ((await sqJson("locations"))?.locations || []).map((l: any) => l.id).slice(0, 10);
  if (!locs.length) throw new Error("square locations 0");
  const start = new Date(Date.now() - 200 * 86400000).toISOString();
  let cursor = "";
  for (let i = 0; i < 40; i++) {
    const d = await sqJson("orders/search", { location_ids: locs, limit: 500, ...(cursor ? { cursor } : {}), query: { filter: { date_time_filter: { created_at: { start_at: start } }, state_filter: { states: ["COMPLETED", "OPEN"] } }, sort: { sort_field: "CREATED_AT", sort_order: "DESC" } } });
    if (!d) throw new Error("square orders/search 404");
    for (const o of d.orders || []) {
      const hay = [...(o.line_items || []).map((l: any) => `${l.name || ""} ${l.note || ""}`), o.reference_id || "", o.note || ""].join(" ").toUpperCase();
      for (const rid of rids) if (hay.includes(rid.toUpperCase())) out.get(rid)!.push(o);
    }
    cursor = d.cursor || "";
    if (!cursor) return out;
  }
  throw new Error("square orders/search too many pages"); // 全部は見られていない＝「入金なし」と言えない
}
async function auditPaid(write: boolean) {
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const q = (cols: string) => `status=eq.paid&or=(return_date.gte.${today},lend_date.gte.${today})&select=reservation_id,amount,square_order_id,lend_date,return_date,memo${cols}&limit=1000`;
  type Row = { store: string; reservation_id: string; amount: number; square_order_id: string | null; lend_date: string; return_date: string | null; memo: string | null; local_paid_at?: string | null };
  const rows: Row[] = [];
  const err: string[] = [];
  const load = async (store: string, u: string, k: string, path: string) => {
    const r = await fetch(`${u}/rest/v1/${path}`, { headers: { apikey: k, Authorization: `Bearer ${k}` } });
    if (!r.ok) { err.push(`${store} ${r.status}`); return []; }
    return ((await r.json()) as any[]).map((x) => ({ ...x, store }));
  };
  rows.push(...await load("札幌", SB_URL, SB_KEY, `jalan_payments?${q("")}`));
  rows.push(...await load("那覇", SB_URL, SB_KEY, `nha_jalan_payments?${q(",local_paid_at")}`));
  if (BT_URL && BT_KEY) {
    const bt = await load("高松", BT_URL, BT_KEY, `bt_jalan_payments?${q("")}`);
    // BUDDICA の予約は集金の口座が別なので見ない
    const ids = bt.map((x) => `"${String(x.reservation_id).replace(/"/g, "")}"`).join(",");
    const hdm = ids ? new Set((await load("高松", BT_URL, BT_KEY, `bt_reservations?id=in.(${encodeURIComponent(ids)})&brand=eq.HDM&select=id`)).map((x: any) => String(x.id))) : new Set<string>();
    rows.push(...bt.filter((x) => hdm.has(String(x.reservation_id))));
  }
  const target = rows.filter((x) => !x.local_paid_at && !BY_HAND.test(String(x.memo || "")));
  const ok: Row[] = [], rest: Row[] = [], none: Row[] = [];
  for (const x of target) {
    try {
      const o = x.square_order_id ? (await sqJson(`orders/${encodeURIComponent(x.square_order_id)}`))?.order : null;
      (o && await squareOrderPaid(o, SQ) ? ok : rest).push(x);
    } catch (e) { err.push(String((e as Error)?.message || e).slice(0, 60)); }
  }
  try {
    const found = await ordersByResv(rest.map((x) => x.reservation_id));
    for (const x of rest) {
      try {
        let hit = false;
        for (const o of found.get(x.reservation_id) || []) if (await squareOrderPaid(o, SQ)) { hit = true; break; }
        (hit ? ok : none).push(x);
      } catch (e) { err.push(String((e as Error)?.message || e).slice(0, 60)); }
    }
  } catch (e) { err.push(String((e as Error)?.message || e).slice(0, 60)); }
  if (write) {
    const md = (d: unknown) => { const m = String(d || "").match(/^\d{4}-(\d{2})-(\d{2})/); return m ? `${+m[1]}/${+m[2]}` : ""; };
    const items = none.map((x) => ({ ref: AUDIT_REF + x.reservation_id, src: "issue", kind: "要確認", owner: `${x.store}スタッフ`, dept: x.store, use_date: x.lend_date, amount: x.amount, options: [], raised_by: "自動確認（済みの印と入金）", status: "確認待ち",
      merchant: `じゃらん ${x.reservation_id}（${md(x.lend_date)}〜${md(x.return_date)}）`, question: "「支払い済み」の印がありますが、Squareに入金が見つかりません。現金などで受け取っていますか。受け取っていなければ、出発前に集金が必要です" }));
    const errItem = { ref: AUDIT_REF + "error", src: "issue", kind: "要確認", owner: "Claude", dept: "全店", use_date: today, amount: null as any, options: [], raised_by: "自動確認（済みの印と入金）", status: "確認待ち", merchant: "「支払い済み」の印と入金の自動確認", question: `Squareの照会に失敗し、確かめられない予約がありました（${[...new Set(err)].slice(0, 3).join("、")}）` };
    const put = async (list: unknown[], dup: string) => {
      if (!list.length) return;
      const r = await fetch(`${SB_URL}/rest/v1/acct_review_items?on_conflict=ref`, { method: "POST", headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "content-type": "application/json", Prefer: `resolution=${dup},return=minimal` }, body: JSON.stringify(list) });
      if (!r.ok) console.error("[paid-audit] insert", await r.text());
    };
    await put(items, "ignore-duplicates"); // 同じ予約は1回だけ載せる（答え済み・取下げの行も上書きしない）
    await put(err.length ? [errItem] : [], "merge-duplicates"); // 失敗の知らせは、前に片付いていても出し直す
    const done = ok.map((x) => AUDIT_REF + x.reservation_id);
    if (!err.length) done.push(AUDIT_REF + "error");
    const close = async (refs: string[]) => { if (refs.length) await sbPatch(SB_URL, SB_KEY, `acct_review_items?ref=in.(${refs.map((x) => encodeURIComponent(`"${x}"`)).join(",")})&status=eq.${encodeURIComponent("確認待ち")}`, { status: "入力済", applied_at: new Date().toISOString() }); };
    for (let i = 0; i < done.length; i += 50) await close(done.slice(i, i + 50));
  }
  console.log(`[paid-audit] target=${target.length} ok=${ok.length} none=${none.length} err=${err.length}`);
  return { target: target.length, ok: ok.length, none: none.map((x) => `${x.store}:${x.reservation_id}`), err: [...new Set(err)] };
}

Deno.serve(async (req) => {
  const p = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  // ★security 2026-10-23: {test:true} での素通りを廃止（cron は x-cron-secret 付き）
  if (!CRON_SECRET || req.headers.get("x-cron-secret") !== CRON_SECRET) return new Response("forbidden", { status: 403 });
  const dry = !!p.dry;
  const fixed: string[] = [];
  let checked = 0;
  sqErr = 0; sqLast = "";

  // 対象: MAIN(jalan_payments/nha_jalan_payments=status系, nha_accounting/spk_accounting=paid系) + BT(bt_jalan_payments/bt_accounting)
  const targets = [
    { db: "main", tbl: "jalan_payments", kind: "status", filt: "status=in.(link_created,email_sent)&square_order_id=not.is.null", key: "reservation_id" },
    { db: "main", tbl: "nha_jalan_payments", kind: "status", filt: "status=in.(link_created,email_sent)&square_order_id=not.is.null", key: "reservation_id" },
    { db: "main", tbl: "nha_accounting", kind: "paid", filt: "paid=eq.false&square_order_id=not.is.null&type=in.(advance,extra_sales)", key: "id" },
    { db: "main", tbl: "spk_accounting", kind: "paid", filt: "paid=eq.false&square_order_id=not.is.null&type=in.(advance,extra_sales)", key: "id" },
    { db: "bt", tbl: "bt_jalan_payments", kind: "status", filt: "status=in.(link_created,email_sent)&square_order_id=not.is.null", key: "reservation_id" },
    { db: "bt", tbl: "bt_accounting", kind: "paid", filt: "paid=eq.false&square_order_id=not.is.null&type=in.(advance,extra_sales)", key: "id" },
  ];
  for (const t of targets) {
    const u = t.db === "bt" ? BT_URL : SB_URL, k = t.db === "bt" ? BT_KEY : SB_KEY;
    if (!u || !k) continue;
    const rows = await sbGet(u, k, `${t.tbl}?${t.filt}&select=${t.key},square_order_id&limit=500`);
    for (const r of rows) {
      checked++;
      if (!(await squarePaid(r.square_order_id))) continue;
      // Squareで払われているのにDB未払い＝webhook見逃し → 是正
      const patch = t.kind === "paid" ? { paid: true } : { status: "paid", paid_at: new Date().toISOString() };
      if (!dry) await sbPatch(u, k, `${t.tbl}?${t.key}=eq.${encodeURIComponent(r[t.key])}`, patch);
      fixed.push(`${t.tbl}:${r[t.key]}`);
    }
  }
  if (fixed.length > 0 && !dry) {
    await notifySlack(`⚠️ *決済 消し込み漏れを是正（webhook見逃し検知）* ${fixed.length}件\n${fixed.slice(0, 20).join("\n")}\n→ DBをpaid化しました（誤催促を防止）。webhookの疎通を確認してください。`);
  }
  let audit: unknown = null;
  if (p.audit || new Date().getUTCHours() === 0) {
    try { audit = await auditPaid(!dry); } catch (e) { console.error("[paid-audit]", String(e)); }
  }
  console.log(`[reconcile] checked=${checked} fixed=${fixed.length} sqErr=${sqErr}${sqErr ? `(${sqLast})` : ""}`);
  return new Response(JSON.stringify({ ok: true, checked, fixed: fixed.length, detail: fixed, audit }), { headers: { "content-type": "application/json" } });
});

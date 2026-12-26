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
  console.log(`[reconcile] checked=${checked} fixed=${fixed.length} sqErr=${sqErr}${sqErr ? `(${sqLast})` : ""}`);
  return new Response(JSON.stringify({ ok: true, checked, fixed: fixed.length, detail: fixed }), { headers: { "content-type": "application/json" } });
});

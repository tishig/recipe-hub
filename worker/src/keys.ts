// 書き込み用の鍵と招待
// - 管理者の鍵: 秘密の値 WRITE_KEYS（{"<鍵>": "<作者名>"}）。全員の鍵と招待を見られ、取り消せる。
// - 招待で配る鍵: D1 の write_keys。ハッシュ値だけを保存し、鍵そのものは発行時にだけ返す。
//   招待は、受け取った鍵が初めて使われる（その鍵で接続する）まで有効。それまでは受け取り直せて、前の鍵は消える。
//   その鍵でレシピを1件でも登録・改訂した人は、自分でも他の人を招待できる。一覧と取り消しは管理者だけ。
import { ToolError, type Env } from "./tools.ts";
import { countWrite, tooFast } from "./limits.ts";

export interface Writer { author: string; admin: boolean; keyHash?: string } // keyHash は招待で配った鍵のときだけ

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DEFAULT_DAYS = 7;
const MAX_DAYS = 30;
const MAX_PENDING = 5; // 管理者以外が同時に出しておける未使用の招待の数

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken(prefix: string, bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return prefix + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function admins(env: Env): Record<string, string> {
  try { return JSON.parse(env.WRITE_KEYS || "{}") as Record<string, string>; } catch { return {}; }
}

// 鍵から書き手を引く。知らない鍵・取り消された鍵は null
export async function resolveWriter(env: Env, key: string | null): Promise<Writer | null> {
  if (!key) return null;
  const map = admins(env);
  if (Object.prototype.hasOwnProperty.call(map, key)) return { author: map[key], admin: true };
  const keyHash = await sha256(key);
  try {
    const row = await env.DB.prepare("SELECT author, first_used, invite_hash FROM write_keys WHERE key_hash = ? AND revoked IS NULL")
      .bind(keyHash).first<{ author: string; first_used: string | null; invite_hash: string | null }>();
    if (!row) return null;
    if (!row.first_used) {
      // この鍵での最初の接続。ここで招待を使用済みにする（以後、招待から鍵を受け取り直せない）
      const now = new Date().toISOString();
      const [mine] = await env.DB.batch([
        env.DB.prepare("UPDATE write_keys SET first_used = ? WHERE key_hash = ? AND first_used IS NULL AND revoked IS NULL").bind(now, keyHash),
        env.DB.prepare("UPDATE invites SET used = ? WHERE code_hash = ? AND used IS NULL").bind(now, row.invite_hash ?? ""),
      ]);
      // 同時に受け取り直されて、この鍵が消えていた場合
      if (!mine.meta.changes && !(await env.DB.prepare("SELECT 1 FROM write_keys WHERE key_hash = ? AND revoked IS NULL").bind(keyHash).first())) return null;
    }
    return { author: row.author, admin: false, keyHash };
  } catch {
    // 列や表がまだ無い（プログラムの公開が表の変更より先になった）場合。古い形で引き直す
    try {
      const row = await env.DB.prepare("SELECT author FROM write_keys WHERE key_hash = ? AND revoked IS NULL").bind(keyHash).first<{ author: string }>();
      return row ? { author: row.author, admin: false, keyHash } : null;
    } catch { return null; }
  }
}

function requireWriter(writer: Writer | null): Writer {
  if (!writer) throw new ToolError("この操作には書き込み用の鍵が必要です。招待コードがあれば redeem_invite で鍵を受け取れます");
  return writer;
}

function requireAdmin(writer: Writer | null): Writer {
  if (!writer?.admin) throw new ToolError("この操作は管理者の鍵でのみ使えます");
  return writer;
}

// レシピの登録・改訂・フォークが成功したときに呼ぶ。この鍵での最初の1回だけ記録する
export async function markOnboarded(env: Env, writer: Writer | null) {
  if (!writer?.keyHash) return;
  await env.DB.prepare("UPDATE write_keys SET onboarded = ? WHERE key_hash = ? AND onboarded IS NULL")
    .bind(new Date().toISOString(), writer.keyHash).run();
}

async function nameInUse(env: Env, author: string, now: string): Promise<string | null> {
  if (Object.values(admins(env)).includes(author)) return "管理者の名前です";
  const key = await env.DB.prepare("SELECT 1 FROM write_keys WHERE author = ? AND revoked IS NULL LIMIT 1").bind(author).first();
  if (key) return "すでに鍵を持っている人の名前です";
  const inv = await env.DB.prepare("SELECT 1 FROM invites WHERE author = ? AND used IS NULL AND expires > ? LIMIT 1").bind(author, now).first();
  if (inv) return "未使用の招待がすでにあります";
  const rec = await env.DB.prepare("SELECT 1 FROM recipes WHERE author = ? LIMIT 1").bind(author).first();
  if (rec) return "すでにレシピを登録している作者の名前です";
  return null;
}

export async function createInvite(env: Env, a: any, writer: Writer | null, origin: string) {
  const me = requireWriter(writer);
  await countWrite(env, me, "invite"); // 断られる分も数える
  const author = a.author;
  if (typeof author !== "string" || !SLUG.test(author) || author.length > 30) {
    throw new ToolError("author は英小文字・数字・ハイフンのみ、30文字まで（例: hanako）");
  }
  const days = a.days ?? DEFAULT_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new ToolError(`days は 1〜${MAX_DAYS} の整数`);
  const now = new Date();
  if (!me.admin) {
    const row = await env.DB.prepare("SELECT onboarded FROM write_keys WHERE key_hash = ?").bind(me.keyHash).first<{ onboarded: string | null }>();
    if (!row?.onboarded) {
      throw new ToolError("他の人を招待できるのは、この鍵でレシピを1件以上登録（add_recipe / fork_recipe）または改訂（update_recipe）してからです");
    }
  }
  if (a.allow_existing) {
    // 他人の作者名の鍵を作れると、その人のレシピを書き換えられてしまう
    if (!me.admin && author !== me.author) throw new ToolError("allow_existing で招待できるのは自分の作者名だけです（自分の別のエージェント用）");
  } else {
    const why = await nameInUse(env, author, now.toISOString());
    if (why) {
      throw new ToolError(`"${author}" は${why}。別の名前にしてください。同じ人の別のエージェント用なら allow_existing: true を付けます（同じ作者名の鍵は、その作者のレシピを改訂できます。管理者以外は自分の作者名のみ）`);
    }
  }
  if (!me.admin) {
    const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM invites WHERE created_by = ? AND used IS NULL AND expires > ?")
      .bind(me.author, now.toISOString()).first<{ n: number }>();
    if ((pending?.n ?? 0) >= MAX_PENDING) throw new ToolError(`未使用の招待は同時に${MAX_PENDING}件までです。使われるか、期限が切れるまでお待ちください`);
  }
  const code = randomToken("inv_", 16);
  const expires = new Date(now.getTime() + days * 86400_000).toISOString();
  await env.DB.prepare("INSERT INTO invites (code_hash, author, created_by, created, expires) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256(code), author, me.author, now.toISOString(), expires).run();
  return {
    author, invite_code: code, invite_url: `${origin}/invite/${code}`, expires,
    how_to_share: "Give the invite_url to the invited person only. They open it in a browser: the page gives them their write key and step-by-step setup for ChatGPT, Claude and other clients. Until their agent connects with the key for the first time they can reopen the page and get a fresh key (the previous one stops working); after that the invite is finished. (redeem_invite with the code is only for an agent that is already connected to this server without a key.)",
  };
}

function connectHelp(origin: string, key: string) {
  return {
    mcp_url: `${origin}/mcp`,
    header: `Authorization: Bearer ${key}`,
    claude_code: `claude mcp add --transport http recipe-hub ${origin}/mcp --header "Authorization: Bearer ${key}"`,
    url_only_clients: `${origin}/mcp?key=${key}`,
  };
}

export async function redeemInvite(env: Env, a: any, origin: string) {
  const code = typeof a.code === "string" ? a.code.trim() : "";
  if (!code) throw new ToolError("招待コード（code）が必要です");
  if (code.length > 100) throw new ToolError("この招待コードは見つかりません");
  const codeHash = await sha256(code);
  const now = new Date().toISOString();
  const inv = await env.DB.prepare("SELECT author, created_by, expires, used FROM invites WHERE code_hash = ?")
    .bind(codeHash).first<{ author: string; created_by: string; expires: string; used: string | null }>();
  if (!inv) throw new ToolError("この招待コードは見つかりません");
  if (inv.used) throw new ToolError("この招待はすでに使われています（受け取った鍵でエージェントが接続済みです）。鍵をなくした場合は、招待した人に新しい招待を頼んでください");
  if (inv.expires <= now) throw new ToolError("この招待コードは期限が切れています。招待した人に新しい招待を頼んでください");

  const key = randomToken("rh_", 24);
  // 1回の取引で、この招待から前に出した未使用の鍵を消し、新しい鍵を登録する。
  // 招待から出た鍵で有効なのは、いつも最後の1本だけ。招待が使用済みになるのは、鍵が初めて使われたとき（resolveWriter）
  const [, ins] = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM write_keys WHERE invite_hash = ? AND first_used IS NULL
       AND EXISTS (SELECT 1 FROM invites WHERE code_hash = ? AND used IS NULL AND expires > ?)`,
    ).bind(codeHash, codeHash, now),
    env.DB.prepare(
      `INSERT INTO write_keys (key_hash, author, created, invited_by, invite_hash)
       SELECT ?, author, ?, created_by, code_hash FROM invites WHERE code_hash = ? AND used IS NULL AND expires > ?`,
    ).bind(await sha256(key), now, codeHash, now),
  ]);
  if (!ins.meta.changes) throw new ToolError("この招待はすでに使われています");
  return {
    author: inv.author, write_key: key, connect: connectHelp(origin, key),
    next_steps: "Tell the user to reconnect this MCP server with the key (see 'connect'), then writing works. Until the key is used for the first time, the invite can be redeemed again: that issues a new key and cancels this one, so a lost key is not a problem. Once the key has connected, the invite is finished. After they have added or revised at least one recipe with this key, they can also invite other people with create_invite. The key lets anyone write as this author: do not share it or store it in a public place.",
  };
}

export async function listWriters(env: Env, writer: Writer | null) {
  requireAdmin(writer);
  const now = new Date().toISOString();
  const keys = await env.DB.prepare(
    "SELECT author, created, invited_by, first_used, onboarded, revoked FROM write_keys ORDER BY created",
  ).all<{ author: string; created: string; invited_by: string; first_used: string | null; onboarded: string | null; revoked: string | null }>();
  const invites = await env.DB.prepare(
    "SELECT author, created_by, created, expires FROM invites WHERE used IS NULL AND expires > ? ORDER BY created",
  ).bind(now).all();
  return {
    admins: [...new Set(Object.values(admins(env)))],
    // connected: その鍵でエージェントが接続したことがあるか。false なら、鍵を受け取っただけでまだ設定していない
    writers: keys.results.map((k) => ({ ...k, active: !k.revoked, connected: !!k.first_used, can_invite: !k.revoked && !!k.onboarded })),
    pending_invites: invites.results,
  };
}

export async function revokeWriter(env: Env, a: any, writer: Writer | null) {
  requireAdmin(writer);
  const author = a.author;
  if (typeof author !== "string" || !author) throw new ToolError("author が必要です");
  const now = new Date().toISOString();
  const isAdmin = Object.values(admins(env)).includes(author);
  const [keys, invites, theirs] = await env.DB.batch([
    env.DB.prepare("UPDATE write_keys SET revoked = ? WHERE author = ? AND revoked IS NULL").bind(now, author),
    env.DB.prepare("DELETE FROM invites WHERE author = ? AND used IS NULL").bind(author),
    // その人が出していた未使用の招待も止める（管理者の名前の場合は残す）
    env.DB.prepare("DELETE FROM invites WHERE created_by = ? AND used IS NULL AND ? = 0").bind(author, isAdmin ? 1 : 0),
  ]);
  if (!keys.meta.changes && !invites.meta.changes) {
    throw new ToolError(isAdmin
      ? `"${author}" は管理者です。管理者の鍵は秘密の値 WRITE_KEYS から外して取り消します`
      : `"${author}" の有効な鍵や未使用の招待はありません`);
  }
  return {
    author, revoked_keys: keys.meta.changes, cancelled_invites: invites.meta.changes + theirs.meta.changes,
    note: "Recipes already published by this author stay as they are. Keys of people this author had already invited stay valid; revoke them separately if needed.",
  };
}

// ---------- 招待を受け取るWebページ（GET /invite/<コード> で確認、POST で鍵を受け取る） ----------

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// pub: 誰に見せてもよいページ（利用条件）。それ以外は、鍵を表示しうるので保存も検索もさせない
export function page(title: string, body: string, status = 200, pub = false): Response {
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">${pub ? "" : '<meta name="robots" content="noindex">'}
<title>${esc(title)}</title>
<style>
body{font-family:system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;line-height:1.7;color:#222;background:#fafafa}
code,pre{background:#eee;border-radius:4px;font-size:.9rem}code{padding:.1rem .3rem}
pre{padding:.75rem;white-space:pre-wrap;word-break:break-all}
button{font-size:1rem;padding:.6rem 1.2rem;border:0;border-radius:6px;background:#2a6;color:#fff;cursor:pointer}
.warn{background:#fff4d6;border-radius:6px;padding:.75rem}
@media (prefers-color-scheme:dark){body{color:#eee;background:#1b1b1b}code,pre{background:#333}.warn{background:#4a3c10}}
</style></head><body><h1>${esc(title)}</h1>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": pub ? "public, max-age=300" : "no-store", "Referrer-Policy": "no-referrer",
      // このページは鍵を表示する。外部の読み込みを一切許さず、ほかのサイトの枠の中にも表示させない
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function invitePage(env: Env, req: Request, code: string, origin: string): Promise<Response> {
  if (req.method === "POST") {
    if (await tooFast(env.RL_ANON, `invite:${req.headers.get("CF-Connecting-IP") ?? "unknown"}`)) {
      return page("少し待ってからお試しください", "<p>短い時間に何度も試されました。1分ほど待ってから、もう一度お試しください。</p>", 429);
    }
    try {
      const out = await redeemInvite(env, { code }, origin);
      const c = out.connect;
      return page("あなた専用の接続URLができました", `
<p>作者名: <b>${esc(out.author)}</b></p>
<h2>1. このURLをコピーする</h2>
<pre>${esc(c.url_only_clients)}</pre>
<p class="warn">このURLには、あなた専用の鍵が入っています。<b>人に渡さないでください。</b><br>
お使いのAIが初めてつながるまでは、このページを開き直してボタンを押せば、新しいURLを受け取り直せます（前のURLは使えなくなります）。一度つながると、このページは役目を終えます。</p>
<h2>2. お使いのAIに登録する</h2>
<p>登録は、AIとの会話の中からはできません。<b>ブラウザで</b>次の画面を開いて、1でコピーしたURLを貼り付けます（最初の1回だけ）。メニューの名前は変わることがあります。</p>
<h3>ChatGPT（chatgpt.com）</h3>
<ol>
<li>設定 → 「アプリとコネクター」 → 「高度な設定」で「開発者モード」をオンにする。</li>
<li>「アプリとコネクター」に戻り、「作成」を押す。</li>
<li>名前に <code>recipe-hub</code>、MCPサーバーのURLに1のURLを貼り、認証は「認証なし」を選んで作成する。</li>
<li>新しい会話で、入力欄の「＋」から recipe-hub を選ぶ。</li>
</ol>
<p>会社のワークスペースでは、管理者が開発者モードを許可していないと出ないことがあります。</p>
<h3>Claude（claude.ai）</h3>
<ol>
<li>設定 → 「コネクタ」 → 「カスタムコネクタを追加」を押す。</li>
<li>名前に <code>recipe-hub</code>、URLに1のURLを貼って追加する。</li>
</ol>
<h3>Claude Code</h3>
<pre>${esc(c.claude_code)}</pre>
<h3>そのほかのAI</h3>
<p>「MCPサーバー」や「コネクタ」を追加する画面に、1のURLを入れます。ヘッダーを設定できる場合は、URLを <code>${esc(c.mcp_url)}</code> にして、ヘッダーに次を入れるほうが安全です。</p>
<pre>${esc(c.header)}</pre>
<h2>3. AIに話しかける</h2>
<p>登録できたら、AIに「<b>recipe-hub の使い方を教えて</b>」と頼んでください。使い方はAIが recipe-hub から受け取ります。ほかに入れるものはありません。</p>
<p>投稿には<a href="/terms">利用条件</a>が当てはまります。</p>`);
    } catch (err) {
      if (err instanceof ToolError) return page("鍵を発行できませんでした", `<p>${esc(err.message)}</p>`, 400);
      throw err;
    }
  }
  if (req.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  // GET では招待を使わない（リンクの下見などで消費されないように）
  return page("recipe-hub への招待", `
<p>recipe-hub は、ChatGPT や Claude などのAIに追加して使う、共有のレシピ集です。AIに頼んでレシピを探したり、自分のレシピを登録したりできます。</p>
<p>下のボタンを押すと、あなた専用の接続URLと、AIへの登録の手順が表示されます。登録はブラウザで行うので、パソコンで開くのがおすすめです。</p>
<p>途中でページを閉じても大丈夫です。お使いのAIが初めてつながるまでは、このページを開き直して受け取り直せます。</p>
<p>接続URLを受け取ると、<a href="/terms">利用条件</a>に同意したことになります（投稿は公開され、CC BY 4.0 でほかの人が再利用できます）。</p>
<form method="post"><button type="submit">利用条件に同意して接続URLを受け取る</button></form>`);
}

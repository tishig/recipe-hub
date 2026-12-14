// 使いすぎを防ぐ仕組み
// - 1日の書き込み回数（D1 の usage 表）: 招待で入った書き手ごと、および全員の合計
// - 短い時間あたりの回数（Cloudflare の Rate Limiting、設定されていれば）: 接続元ごと・鍵ごと
import { ToolError, type Env } from "./tools.ts";
import type { Writer } from "./keys.ts";

export interface RateLimiter { limit(o: { key: string }): Promise<{ success: boolean }> }

export const MAX_BODY_BYTES = 256 * 1024; // 1回のリクエストの大きさ
export const MAX_BATCH = 10;              // 1回のリクエストにまとめられる呼び出しの数

// 1日あたりの上限（管理者は対象外）。断られた書き込みも1回に数える
const DAILY = {
  recipe: { each: 150, all: 1500, label: "レシピの登録・改訂" },
  master: { each: 60, all: 600, label: "マスターリスト・互換表への追加" },
  invite: { each: 10, all: 100, label: "招待の作成" },
} as const;
export type UsageKind = keyof typeof DAILY;

async function bump(env: Env, author: string, day: string, kind: string): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO usage (author, day, kind, n) VALUES (?, ?, ?, 1)
     ON CONFLICT (author, day, kind) DO UPDATE SET n = n + 1 RETURNING n`,
  ).bind(author, day, kind).first<{ n: number }>();
  return row?.n ?? 1;
}

// 書き込みの前に呼ぶ。上限を超えていたら断る
export async function countWrite(env: Env, writer: Writer, kind: UsageKind) {
  if (writer.admin) return;
  const day = new Date().toISOString().slice(0, 10);
  const lim = DAILY[kind];
  const mine = await bump(env, writer.author, day, kind);
  if (mine === 1) {
    // その日の最初の書き込みのついでに、古い記録を片づける
    const old = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
    await env.DB.prepare("DELETE FROM usage WHERE day < ?").bind(old).run();
  }
  if (mine > lim.each) {
    throw new ToolError(`${lim.label}は1日${lim.each}回までです（協定世界時の0時に戻ります）。明日また試してください`);
  }
  if ((await bump(env, "*", day, kind)) > lim.all) {
    throw new ToolError(`今日は${lim.label}が全体の上限に達しました（協定世界時の0時に戻ります）。明日また試してください`);
  }
}

// 短い時間あたりの回数。設定されていない環境（手元の試験など）では何もしない
export async function tooFast(limiter: RateLimiter | undefined, key: string): Promise<boolean> {
  if (!limiter) return false;
  try { return !(await limiter.limit({ key })).success; } catch { return false; }
}

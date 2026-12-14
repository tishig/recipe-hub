-- 書き込みの回数（1日ごと）。招待で入った書き手が、短時間に大量の書き込みをできないようにする。
-- author が '*' の行は、管理者以外の全員の合計。
CREATE TABLE IF NOT EXISTS usage (
  author TEXT NOT NULL,
  day TEXT NOT NULL,           -- UTC の日付（YYYY-MM-DD）
  kind TEXT NOT NULL,          -- recipe / master / invite
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (author, day, kind)
);

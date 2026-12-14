-- 招待は「受け取った鍵が初めて使われるまで」有効にする。
-- それまでは招待ページを開き直して鍵を受け取り直せる（前の未使用の鍵は消す）。
ALTER TABLE write_keys ADD COLUMN invite_hash TEXT;  -- この鍵を出した招待（invites.code_hash）
ALTER TABLE write_keys ADD COLUMN first_used TEXT;   -- この鍵で初めて接続した日時。まだなら NULL
-- これまでに出した鍵は、使われたものとして扱う（招待はすでに使用済みになっている）
UPDATE write_keys SET first_used = created WHERE first_used IS NULL;
-- invites.used の意味は「受け取った鍵が初めて使われた日時」に変わる

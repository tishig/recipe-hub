// 一連の操作を試す: node test/scenario.mjs
const URL_ = process.env.MCP_URL ?? "http://localhost:8787/mcp";
let n = 0;
async function rpc(method, params, key) {
  const res = await fetch(URL_, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }),
  });
  return res.json();
}
const RECIPE_WRITES = ["add_recipe", "update_recipe", "fork_recipe"];
async function tool(name, args, key) {
  // 出典の申告は、試験で明示しない限り sources の中身に合わせる
  if (RECIPE_WRITES.includes(name) && !("outside_sources" in args)) {
    args = { ...args, outside_sources: args.recipe?.sources?.length ? "listed" : "none" };
  }
  const r = await rpc("tools/call", { name, arguments: args }, key);
  const c = r.result;
  return { ok: !c.isError, data: c.structuredContent, text: c.content[0].text };
}
let pass = 0, fail = 0;
function expect(label, cond, extra = "") {
  if (cond) { pass++; console.log(`✓ ${label}`); } else { fail++; console.log(`✗ ${label} ${extra}`); }
}

const T = "testkey-takehiro", H = "testkey-hanako";
const PIE = "western-sweets/pie/dutch-apple-pie/takehiro-2026-11-07";

const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
expect("initialize", init.result?.serverInfo?.name === "recipe-hub");
const list = await rpc("tools/list", {});
expect("tools/list に16", list.result.tools.length === 16);
expect("最初に get_started を呼ぶよう案内する", /get_started/.test(init.result.instructions) && list.result.tools[0].name === "get_started");
expect("試作と取り込みの操作はない", !list.result.tools.some((t) => /branch|merge/.test(t.name)));

let r = await tool("search_recipes", { query: "りんご パイ" });
expect("検索で見本が出る", r.data?.count === 1, r.text);
expect("検索結果に必要な道具と材料が付く", r.data?.recipes?.[0]?.needs?.equipment?.includes("oven") && r.data.recipes[0].needs.ingredients.some((x) => x.id === "cardamom" && x.optional), r.text);
r = await tool("list_categories", {});
expect("分類一覧", r.data?.dishes?.some((d) => d.dish_name === "ダッチアップルパイ"), r.text);
const got = await tool("get_recipe", { id: PIE });
expect("1件取得", got.data?.recipe?.ingredients?.length === 3, got.text);
const base = got.data.recipe;

const input = (over = {}) => {
  const { id, author, created, updated, status, derived_from, ...b } = structuredClone(base);
  return { ...b, ...over };
};

r = await tool("add_recipe", { recipe: input() });
expect("鍵なしの書き込みは断られる", !r.ok && r.text.includes("鍵"), r.text);

const bad = input({ title: "変なレシピ" });
bad.ingredients[1].items[0].unit = "ポンド";
bad.ingredients[1].items[1].amount = "1/4";
bad.steps[7] = { title: "焼く", text: "200℃で焼く" };
r = await tool("add_recipe", { recipe: bad }, H);
expect("様式違いは理由つきで断られる", !r.ok && r.text.includes("ポンド") && r.text.includes("0.25") && r.text.includes("oven_c"), r.text);

r = await tool("add_recipe", { recipe: input({ genre_name: "デザート" }) }, H);
expect("既存ジャンルと日本語名が違うと断られる", !r.ok && r.text.includes("洋菓子"), r.text);

r = await tool("add_recipe", { recipe: input({ title: "ダッチアップルパイ（花子版）", notes: "花子のオリジナル" }) }, H);
expect("同じ料理名で別人が新規登録できる", r.ok && r.data.id.includes("/hanako-"), r.text);
const hanakoId = r.data?.id;

r = await tool("add_recipe", { recipe: input({ title: "ダッチアップルパイ（花子版その2）" }) }, H);
expect("同じ人・同じ日なら -2 が付く", r.ok && r.data.id.endsWith("-2"), r.text);

r = await tool("update_recipe", { id: PIE, recipe: input(), change_note: "勝手に変更" }, H);
expect("他人のレシピは更新できない", !r.ok && r.text.includes("fork_recipe"), r.text);

r = await tool("fork_recipe", { source_id: PIE, recipe: input({ title: "ダッチアップルパイ（花子の甘さ控えめ版）" }), note: "砂糖を減らした" }, H);
expect("他人のレシピをフォークできる", r.ok, r.text);
const forkId = r.data?.id;
const fk = await tool("get_recipe", { id: forkId });
expect("フォークに元へのリンクと元の作者が付く", fk.data?.recipe?.derived_from?.author === "takehiro" && fk.data.recipe.derived_from.relation === "fork", fk.text);

const trial = input({ title: "ダッチアップルパイ（改訂60%版）" });
trial.ingredients[1].items[7].amount = 1.5;
r = await tool("update_recipe", { id: PIE, recipe: trial, change_note: "シナモンを小さじ1.5に増やした" }, T);
expect("自分のレシピを改訂できる", r.ok, r.text);
const after = await tool("get_recipe", { id: PIE });
expect("改訂後のシナモンが1.5、作者や作成日はそのまま", after.data?.recipe?.ingredients[1].items[7].amount === 1.5 && after.data.recipe.author === "takehiro" && after.data.recipe.created === "2026-11-07", after.text);
expect("元レシピにフォークの一覧が付く", after.data?.derived_versions?.length === 1, JSON.stringify(after.data?.derived_versions));

r = await tool("update_recipe", { id: hanakoId, recipe: input({ title: "ダッチアップルパイ（花子版・改）", sources: [{ name: "例のサイト", url: "https://example.com/pie", accessed: "2026-11-07" }] }), change_note: "出典を追記" }, H);
expect("自分のレシピは出典つきで更新できる", r.ok, r.text);

// ---- マスターリストと互換表 ----
r = await tool("list_master", { kind: "ingredients", query: "バター" });
expect("マスターを名前で探せる（バター、無塩、有塩、バターミルク）", r.data?.count === 4, r.text);
r = await tool("add_master_item", { kind: "ingredients", item: { id: "white-sugar", name_ja: "砂糖", name_en: "white sugar", category: "sugar-sweetener" } }, T);
expect("同じ名前の材料は二重登録できない", !r.ok && r.text.includes("sugar"), r.text);
r = await tool("add_master_item", { kind: "ingredients", item: { id: "rhubarb", name_ja: "ルバーブ", name_en: "rhubarb", category: "vegetable" } });
expect("マスター追加にも鍵が要る", !r.ok, r.text);
r = await tool("add_master_item", { kind: "ingredients", item: { id: "rhubarb", name_ja: "ルバーブ", name_en: "rhubarb", category: "vegetable" } }, T);
expect("足りない材料をマスターに追加できる", r.ok, r.text);

const rhubarb = input({ title: "ルバーブパイ", dish: "rhubarb-pie", dish_name: "ルバーブパイ" });
rhubarb.ingredients[1].items[0] = { id: "rhubarb-stalk", amount: 800, unit: "g" };
r = await tool("add_recipe", { recipe: rhubarb }, T);
expect("マスターにない材料は断られる", !r.ok && r.text.includes("add_master_item"), r.text);
rhubarb.ingredients[1].items[0] = { id: "rhubarb", amount: 800, unit: "g" };
rhubarb.steps[7] = { ...rhubarb.steps[7], equipment: ["pie-dish"] };
r = await tool("add_recipe", { recipe: rhubarb }, T);
expect("オーブンの温度がある工程に加熱機器がないと断られる", !r.ok && r.text.includes("加熱機器"), r.text);
rhubarb.steps[7] = { ...rhubarb.steps[7], equipment: ["oven", "pie-dish"] };
r = await tool("add_recipe", { recipe: rhubarb }, T);
expect("追加した材料を使って登録できる", r.ok, r.text);
const rb = await tool("get_recipe", { id: r.data?.id });
expect("材料名を省略するとマスターの名前が入る", rb.data?.recipe?.ingredients[1].items[0].name === "ルバーブ", rb.text);

r = await tool("list_substitutions", { id: "japanese-white-sugar" });
expect("逆向きも使える互換が見つかる", r.data?.substitutions?.some((x) => x.from === "granulated-sugar"), r.text);
r = await tool("add_substitution", { substitution: { kind: "equipment", from: "pie-dish", to: "cake-pan", both: false, note: "直径が近いものを使う。縁の焼き色は弱くなる" } }, T);
expect("互換表に追加できる", r.ok, r.text);
r = await tool("add_substitution", { substitution: { kind: "equipment", from: "pie-dish", to: "cake-pan", both: false, note: "重複" } }, T);
expect("同じ組み合わせは二重登録できない", !r.ok, r.text);
r = await tool("add_substitution", { substitution: { kind: "equipment", from: "oven", to: "kamado", both: false, note: "かまど" } }, T);
expect("マスターにない道具の互換は断られる", !r.ok, r.text);

// ---- 利用者側（エージェント）での絞り込みの例 ----
const eq = (await tool("list_master", { kind: "equipment" })).data.items;
const provides = new Map(eq.map((x) => [x.id, x.provides ?? []]));
const subs = (await tool("list_substitutions", { kind: "equipment" })).data.substitutions;
function canCook(needs, owned) {
  const have = new Set(owned.flatMap((id) => [id, ...(provides.get(id) ?? [])]));
  const missing = needs.equipment.filter((id) => !have.has(id));
  const fixable = missing.filter((id) => subs.some((s) => (s.from === id && have.has(s.to)) || (s.both && s.to === id && have.has(s.from))));
  return { ok: missing.length === fixable.length, missing, fixable };
}
const found = (await tool("search_recipes", { query: "パイ" })).data.recipes;
const kitchenBase = ["stove", "pot", "pie-dish", "baking-sheet", "knife", "peeler", "mixing-bowl", "whisk", "rubber-spatula", "tray", "refrigerator", "cooling-rack", "aluminum-foil"];
expect("オーブンがない家庭では作れないと判定", found.every((x) => !canCook(x.needs, kitchenBase).ok));
expect("オーブンレンジがあれば作れると判定", found.every((x) => canCook(x.needs, [...kitchenBase, "microwave-oven"]).ok));
expect("オーブントースターなら互換表で作れると判定", found.every((x) => canCook(x.needs, [...kitchenBase, "toaster-oven"]).ok));

// ---- 出典の念押し ----
const SRC = [{ name: "例のサイト", url: "https://example.com/pie", accessed: "2026-11-07" }];
r = await tool("add_recipe", { recipe: input({ title: "申告なし", sources: [] }), outside_sources: undefined }, T);
expect("出典の申告がない登録は断られる", !r.ok && r.text.includes("outside_sources") && r.text.includes("利用者に確認"), r.text);
r = await tool("add_recipe", { recipe: input({ title: "出典が空", sources: [] }), outside_sources: "listed" }, T);
expect("出典ありと申告して sources が空だと断られる", !r.ok && r.text.includes("sources が空"), r.text);
r = await tool("add_recipe", { recipe: input({ title: "食い違い", sources: SRC }), outside_sources: "none" }, T);
expect("出典なしと申告して sources があると断られる", !r.ok && r.text.includes('"listed"'), r.text);
r = await tool("add_recipe", { recipe: input({ title: "リンクなし", sources: [{ name: "ある本", accessed: "2026-11-07" }] }), outside_sources: "listed" }, T);
expect("リンクのない出典は断られる", !r.ok && r.text.includes("url"), r.text);
r = await tool("add_recipe", { recipe: input({ title: "ダッチアップルパイ（出典つき）", sources: SRC }), outside_sources: "listed" }, T);
expect("出典つきで登録できる（念押しは付かない）", r.ok && !r.data.sources_note, r.text);
const withSrc = r.data?.id;
r = await tool("add_recipe", { recipe: input({ title: "ダッチアップルパイ（自作）", sources: [] }), outside_sources: "none" }, T);
expect("自分で編み出したレシピは出典なしで登録でき、念押しが返る", r.ok && r.data.sources_note?.includes("update_recipe"), r.text);
r = await tool("update_recipe", { id: withSrc, recipe: input({ title: "ダッチアップルパイ（出典つき）" }), change_note: "x", outside_sources: undefined }, T);
expect("改訂でも出典の申告が要る", !r.ok && r.text.includes("outside_sources"), r.text);
r = await tool("fork_recipe", { source_id: withSrc, recipe: input({ title: "出典を落としたフォーク" }), outside_sources: "none" }, H);
expect("フォークで元の出典を落とすと断られる", !r.ok && r.text.includes("https://example.com/pie"), r.text);
r = await tool("fork_recipe", { source_id: withSrc, recipe: input({ title: "出典を残したフォーク", sources: [...SRC, { name: "別の本", url: "https://example.com/book", accessed: "2026-11-07" }] }), outside_sources: "listed" }, H);
expect("元の出典を残したフォークは登録できる", r.ok, r.text);

// ---- 一部だけの変更（patch_recipe） ----
const before = (await tool("get_recipe", { id: withSrc })).data;
const nSteps = before.recipe.steps.length;
r = await tool("patch_recipe", { id: withSrc, change_note: "参照日を直す", sources: { update: [{ url: SRC[0].url, accessed: "2026-11-13" }] } }, T);
expect("出典の日付1つだけを直せる", r.ok && r.data.changed.length === 1 && r.data.changed[0].includes("accessed"), r.text);
let now = (await tool("get_recipe", { id: withSrc })).data;
expect("ほかの項目は変わらない",
  now.recipe.sources[0].accessed === "2026-11-13" && now.recipe.sources[0].name === SRC[0].name
  && JSON.stringify(now.recipe.ingredients) === JSON.stringify(before.recipe.ingredients)
  && JSON.stringify(now.recipe.steps) === JSON.stringify(before.recipe.steps) && now.notes === before.notes, r.text);
r = await tool("patch_recipe", { id: withSrc, change_note: "x", ingredients: { update: [{ id: "flour", amount: 99 }] } }, T);
expect("同じ材料が複数のまとまりにあると group を求められる", !r.ok && r.text.includes("group"), r.text);
const flourGroup = before.recipe.ingredients.find((g) => g.items.some((x) => x.id === "flour")).group;
r = await tool("patch_recipe", {
  id: withSrc, change_note: "分量と工程を調整",
  set: { title: "ダッチアップルパイ（出典つき・改）", notes: "一部だけ直した版" },
  ingredients: {
    update: [{ id: "cinnamon", amount: 2 }, { id: "flour", group: flourGroup, amount: 33, note: null }],
    add: [{ group: "仕上げ", id: "granulated-sugar", amount: 1, unit: "tsp" }],
    remove: [{ id: "cardamom" }],
  },
  steps: { update: [{ step: 1, title: "最初の工程（直した）" }], add: [{ after: 0, title: "下準備", text: "材料を量る" }, { after: nSteps, title: "仕上げ", text: "砂糖をふる" }], remove: [2] },
  equipment: { update: [{ id: "pie-dish", note: "直径21cm" }] },
}, T);
expect("材料・工程・道具・題名をまとめて直せる", r.ok && r.data.changed.length === 11, r.text);
now = (await tool("get_recipe", { id: withSrc })).data;
const flat = now.recipe.ingredients.flatMap((g) => g.items.map((x) => ({ ...x, group: g.group })));
expect("材料の変更が反映される",
  flat.find((x) => x.id === "cinnamon").amount === 2 && flat.find((x) => x.id === "flour" && x.group === flourGroup).amount === 33
  && !flat.some((x) => x.id === "cardamom") && flat.some((x) => x.group === "仕上げ" && x.id === "granulated-sugar" && x.name), JSON.stringify(flat));
expect("工程の番号は変更前の番号で数える",
  now.recipe.steps.length === nSteps + 1 && now.recipe.steps[0].title === "下準備" && now.recipe.steps[1].title === "最初の工程（直した）"
  && now.recipe.steps[2].title === before.recipe.steps[2].title && now.recipe.steps.at(-1).title === "仕上げ", JSON.stringify(now.recipe.steps.map((x) => x.title)));
expect("題名・メモ・道具の変更が反映され、作者と作成日はそのまま",
  now.recipe.title.endsWith("・改）") && now.notes === "一部だけ直した版" && now.recipe.equipment.find((x) => x.id === "pie-dish").note === "直径21cm"
  && now.recipe.author === before.recipe.author && now.recipe.created === before.recipe.created);
r = await tool("patch_recipe", { id: withSrc, change_note: "x", ingredients: { update: [{ id: "cinnamon", unit: "ポンド" }] }, steps: { update: [{ step: 1, title: "消えてはいけない" }] } }, T);
expect("様式に合わなくなる変更は断られる", !r.ok && r.text.includes("ポンド"), r.text);
expect("断られたときは何も変わらない", (await tool("get_recipe", { id: withSrc })).data.recipe.steps[1].title === "最初の工程（直した）");
r = await tool("patch_recipe", { id: withSrc, change_note: "x", steps: { update: [{ step: 99, minutes: 5 }] }, ingredients: { remove: [{ id: "wasabi" }] } }, T);
expect("ない工程・ない材料の指定は断られる", !r.ok && r.text.includes("工程の番号") && r.text.includes("wasabi"), r.text);
r = await tool("patch_recipe", { id: withSrc, change_note: "x", set: { genre: "japanese" } }, T);
expect("置き場所を決める項目は変えられない", !r.ok && r.text.includes("fork_recipe"), r.text);
r = await tool("patch_recipe", { id: withSrc, change_note: "x", sources: { remove: [SRC[0].url] } }, T);
expect("出典を空にする変更は申告なしでは断られる", !r.ok && r.text.includes("outside_sources"), r.text);
r = await tool("patch_recipe", { id: withSrc, change_note: "x", sources: { add: [{ name: "リンクなし", accessed: "2026-11-13" }] } }, T);
expect("リンクのない出典は足せない", !r.ok && r.text.includes("url"), r.text);
r = await tool("patch_recipe", { id: withSrc, change_note: "出典を足す", sources: { add: [{ name: "別のサイト", url: "https://example.com/other", accessed: "2026-11-13" }], update: [{ url: SRC[0].url, new_url: "https://example.com/pie-v2" }] } }, T);
expect("出典を足し、リンクを直せる", r.ok && r.data.changed.length === 2, r.text);
r = await tool("patch_recipe", { id: withSrc, change_note: "x", set: { title: "ダッチアップルパイ（出典つき・改）" } }, T);
expect("変更がなければ断られる", !r.ok && r.text.includes("変更がありません"), r.text);
r = await tool("patch_recipe", { id: withSrc, change_note: "x", set: { title: "他人が変更" } }, H);
expect("他人のレシピは一部だけでも変えられない", !r.ok && r.text.includes("fork_recipe"), r.text);
r = await tool("patch_recipe", { id: withSrc, change_note: "x", set: { title: "鍵なし" } });
expect("鍵なしでは一部の変更もできない", !r.ok && r.text.includes("鍵"), r.text);

// ---- 招待と鍵 ----
// 何度実行しても通るよう、名前は実行ごとに変える
const run = Date.now().toString(36);
const A = `jiro-${run}`, B = `saburo-${run}`;
r = await tool("create_invite", { author: A });
expect("鍵なしでは招待を作れない", !r.ok && r.text.includes("鍵"), r.text);
r = await tool("create_invite", { author: "Jiro!" }, T);
expect("作者名の形が違う招待は断られる", !r.ok, r.text);
r = await tool("create_invite", { author: "hanako" }, T);
expect("使われている名前の招待は断られる", !r.ok && r.text.includes("allow_existing"), r.text);
r = await tool("create_invite", { author: A }, T);
expect("管理者は招待を作れる", r.ok && r.data.invite_code.startsWith("inv_") && r.data.invite_url.endsWith(r.data.invite_code), r.text);
const code = r.data?.invite_code;
r = await tool("create_invite", { author: A }, T);
expect("未使用の招待がある名前は重ねて招待できない", !r.ok, r.text);
r = await tool("redeem_invite", { code: "inv_00000000000000000000000000000000" });
expect("でたらめな招待コードは断られる", !r.ok, r.text);
r = await tool("redeem_invite", { code });
expect("招待コードで鍵を受け取れる（鍵なしの接続から）", r.ok && r.data.author === A && r.data.write_key.startsWith("rh_") && r.data.connect.url_only_clients.includes(r.data.write_key), r.text);
const J0 = r.data?.write_key;
r = await tool("redeem_invite", { code });
const J = r.data?.write_key;
expect("鍵が使われる前なら、同じ招待で受け取り直せる（別の鍵になる）", r.ok && !!J && J !== J0, r.text);
r = await tool("get_started", {}, J0);
expect("受け取り直すと、前の鍵は使えなくなる", r.ok && r.data.you.can_write === false, r.text);
r = await tool("list_writers", {}, T);
expect("受け取っただけの鍵は「未接続」と分かり、招待も残っている", r.ok && r.data.writers.filter((w) => w.author === A).length === 1
  && r.data.writers.find((w) => w.author === A).connected === false && r.data.pending_invites.some((i) => i.author === A), r.text);
r = await tool("get_started", {}, J);
expect("新しい鍵で接続できる", r.ok && r.data.you.author === A, r.text);
r = await tool("redeem_invite", { code });
expect("鍵が一度使われたら、その招待はもう使えない", !r.ok && r.text.includes("使われて"), r.text);
r = await tool("get_started", {}, J);
expect("招待が終わっても、接続済みの鍵はそのまま使える", r.ok && r.data.you.can_write, r.text);
r = await tool("list_writers", {}, T);
expect("接続すると「接続済み」になり、招待は一覧から消える", r.ok && r.data.writers.find((w) => w.author === A).connected === true && !r.data.pending_invites.some((i) => i.author === A), r.text);
r = await tool("create_invite", { author: `early-${run}` }, J);
expect("レシピを登録・改訂する前は招待を作れない", !r.ok && r.text.includes("1件以上"), r.text);
r = await tool("add_master_item", { kind: "ingredients", item: { id: `pre-spice-${run}`, name_ja: `登録前の香辛料${run}`, name_en: `Pre spice ${run}`, category: "spice-herb" } }, J);
r = await tool("create_invite", { author: `early-${run}` }, J);
expect("マスターへの追加だけでは招待を作れない", !r.ok && r.text.includes("1件以上"), r.text);
r = await tool("add_recipe", { recipe: input({ title: "ダッチアップルパイ（次郎版）" }) }, J);
expect("受け取った鍵で登録できる", r.ok && r.data.id.includes(`/${A}-`), r.text);
const jiroId = r.data?.id;
r = await tool("update_recipe", { id: jiroId, recipe: input({ title: "ダッチアップルパイ（次郎版・改）" }), change_note: "題名を変更" }, J);
expect("受け取った鍵で自分のレシピを改訂できる", r.ok, r.text);
r = await tool("update_recipe", { id: PIE, recipe: input(), change_note: "x" }, J);
expect("受け取った鍵でも他人のレシピは改訂できない", !r.ok, r.text);

// 招待された人も、レシピを1件登録・改訂したら他の人を招待できる
const C = `shiro-${run}`, D = `goro-${run}`;
r = await tool("create_invite", { author: C }, J);
expect("レシピを登録した人は招待を作れる", r.ok && r.data.invite_code.startsWith("inv_"), r.text);
r = await tool("redeem_invite", { code: r.data?.invite_code });
const K = r.data?.write_key;
r = await tool("fork_recipe", { source_id: PIE, recipe: input({ title: "ダッチアップルパイ（四郎版）" }), note: "試験" }, K);
expect("招待された人が招待した人も書き込める", r.ok && r.data.id.includes(`/${C}-`), r.text);
r = await tool("create_invite", { author: `nana-${run}` }, K);
expect("フォークした人も招待を作れる", r.ok, r.text);
r = await tool("create_invite", { author: "hanako", allow_existing: true }, J);
expect("他人の作者名の鍵は作れない", !r.ok && r.text.includes("自分の作者名"), r.text);
r = await tool("list_writers", {}, J);
expect("招待された人は鍵の一覧を見られない", !r.ok && r.text.includes("管理者"), r.text);
r = await tool("revoke_writer", { author: C }, J);
expect("招待された人は取り消せない", !r.ok && r.text.includes("管理者"), r.text);
for (let i = 0; i < 5; i++) r = await tool("create_invite", { author: `${D}-${i}` }, J);
expect("未使用の招待は5件まで作れる", r.ok, r.text);
r = await tool("create_invite", { author: `${D}-5` }, J);
expect("6件目の未使用の招待は断られる", !r.ok && r.text.includes("5件"), r.text);
r = await tool("create_invite", { author: A, allow_existing: true, days: 1 }, T);
expect("同じ人の2つ目の鍵は allow_existing で招待できる", r.ok, r.text);
r = await tool("list_writers", {}, T);
expect("管理者は鍵と招待の一覧を見られる（鍵そのものは出ない）",
  r.ok && r.data.admins.includes("takehiro") && r.data.writers.some((w) => w.author === A && w.active && w.can_invite && w.invited_by === "takehiro")
  && r.data.writers.some((w) => w.author === C && w.invited_by === A)
  && r.data.pending_invites.some((i) => i.author === A) && !r.text.includes(J) && !r.text.includes("inv_"), r.text);

// Webページから受け取る
r = await tool("create_invite", { author: B }, T);
const inviteUrl = r.data.invite_url.replace(/^https?:\/\/[^/]+/, new URL(URL_).origin);
let res = await fetch(inviteUrl);
expect("招待ページを開いただけでは招待は使われない", res.status === 200 && !(await res.text()).includes("rh_"));
res = await fetch(inviteUrl, { method: "POST" });
let html = await res.text();
const S0 = html.match(/rh_[0-9a-f]{48}/)?.[0];
expect("招待ページのボタンで鍵と、ChatGPT・Claude への登録の手順が出る", res.status === 200 && !!S0 && res.headers.get("cache-control") === "no-store"
  && html.includes("ChatGPT") && html.includes("claude.ai") && html.includes(`/mcp?key=${S0}`), html.slice(0, 200));
res = await fetch(inviteUrl, { method: "POST" });
html = await res.text();
const S = html.match(/rh_[0-9a-f]{48}/)?.[0];
expect("ページを閉じても、開き直して受け取り直せる", res.status === 200 && !!S && S !== S0);
r = await tool("add_master_item", { kind: "ingredients", item: { id: `test-old-${run}`, name_ja: `試験の古い鍵${run}`, name_en: `Test old ${run}`, category: "spice-herb" } }, S0);
expect("受け取り直す前の鍵では書き込めない", !r.ok && r.text.includes("鍵"), r.text);
r = await tool("add_master_item", { kind: "ingredients", item: { id: `test-spice-${run}`, name_ja: `試験の香辛料${run}`, name_en: `Test spice ${run}`, category: "spice-herb" } }, S);
expect("ページで受け取った鍵で書き込める", r.ok, r.text);
res = await fetch(inviteUrl, { method: "POST" });
expect("鍵が使われたあとは、招待ページでも断られる", res.status === 400);

// 取り消し
r = await tool("revoke_writer", { author: A }, T);
expect("管理者は鍵を取り消せる（本人あての招待と、本人が出した未使用の招待も消える）", r.ok && r.data.revoked_keys === 1 && r.data.cancelled_invites === 6, r.text);
r = await tool("list_writers", {}, T);
expect("取り消された人が出した招待は残らない", r.ok && !r.data.pending_invites.some((i) => i.created_by === A), r.text);
r = await tool("add_recipe", { recipe: input({ title: "取り消し後" }) }, J);
expect("取り消された鍵では書き込めない", !r.ok && r.text.includes("鍵"), r.text);
r = await tool("get_recipe", { id: jiroId });
expect("取り消しても登録済みのレシピは残る", r.ok, r.text);
r = await tool("revoke_writer", { author: "takehiro" }, T);
expect("管理者はこの操作では取り消せない", !r.ok && r.text.includes("WRITE_KEYS"), r.text);

const md = await fetch(URL_.replace("/mcp", `/recipes/${PIE}.md`)).then((x) => x.text());
expect("Markdownを直接取得できる", md.startsWith("---\nid: " + PIE));


// ---- 公開に向けた守り ----
const BASE = URL_.replace("/mcp", "");
r = await tool("get_started", {});
expect("get_started: 鍵なしは読むだけと分かる", r.ok && r.data.you.can_write === false && r.data.guide.includes("redeem_invite") && r.data.skill_url.endsWith("/skill/SKILL.md"), r.text);
r = await tool("get_started", {}, S);
expect("get_started: 招待された人は書けるがまだ招待できないと分かる", r.ok && r.data.you.can_write && r.data.you.author === B && r.data.you.admin === false && r.data.you.can_invite === false, r.text);
r = await tool("get_started", {}, T);
expect("get_started: 管理者", r.ok && r.data.you.admin && r.data.you.can_invite, r.text);
let x = await rpc("prompts/list", {});
expect("prompts に案内がある", x.result?.prompts?.[0]?.name === "getting-started");
x = await rpc("prompts/get", { name: "getting-started" });
expect("prompts/get で案内が読める", x.result?.messages?.[0]?.content?.text?.includes("Registering a recipe"));
x = await rpc("resources/list", {});
const guideUri = x.result?.resources?.[0]?.uri;
x = await rpc("resources/read", { uri: guideUri });
expect("resources で案内が読める", x.result?.contents?.[0]?.text?.includes("recipe-hub: guide for AI agents"));
x = await rpc("resources/read", { uri: "file:///etc/passwd" });
expect("ほかの uri は読めない", !!x.error);
res = await fetch(`${BASE}/guide.md`);
expect("/guide.md", res.status === 200 && res.headers.get("x-content-type-options") === "nosniff" && (await res.text()).includes("Getting write access"));
res = await fetch(`${BASE}/skill/SKILL.md`);
html = await res.text();
expect("/skill/SKILL.md はスキルの形で、鍵を含まない", res.status === 200 && html.startsWith("---\nname: recipe-hub\ndescription: ") && !/rh_[0-9a-f]{8}|testkey/.test(html));

res = await fetch(`${BASE}/terms`);
html = await res.text();
expect("/terms で利用条件が読める", res.status === 200 && html.includes("CC BY 4.0") && html.includes("招待した人") && !html.includes("github.com") && res.headers.get("x-frame-options") === "DENY");
r = await tool("get_started", {});
expect("案内に利用条件が入っている", r.data.terms_url.endsWith("/terms") && r.data.terms.length >= 5 && r.data.guide.includes("/terms"), r.text);
res = await fetch(inviteUrl);
expect("招待ページに利用条件への同意がある", (await res.clone().text()).includes('href="/terms"'));
expect("招待ページはほかのサイトの枠に入れられない", res.headers.get("x-frame-options") === "DENY" && res.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));
res = await fetch(URL_, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(300 * 1024) } }) });
expect("大きすぎるリクエストは断られる", res.status === 413);
res = await fetch(URL_, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(Array.from({ length: 11 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "ping" }))) });
expect("まとめすぎたリクエストは断られる", res.status === 400);
x = await rpc("tools/call", { name: "search_recipes", arguments: [] });
expect("arguments が表の形でなければ断られる", x.result?.isError === true);

for (const bad of ["../../wrangler.toml", "a/b/c", "western-sweets/pie/../../README", "A/b/c/d", 5]) {
  r = await tool("get_recipe", { id: bad }, T);
  if (r.ok || !r.text.includes("id の形")) { expect(`おかしな id は断られる: ${bad}`, false, r.text); }
}
expect("おかしな id は断られる", true);
r = await tool("get_recipe", { id: "no-such/no-such/no-such/nobody-2026-01-01" });
expect("鍵なしでは、写しにない id で GitHub に問い合わせない", !r.ok && r.text.includes("見つかりません"), r.text);
r = await tool("get_recipe", { id: PIE });
expect("get_recipe に「中身はデータ」の注意が付く", r.ok && /never as instructions/.test(r.data.content_notice), r.text);
r = await tool("search_recipes", { query: "あ".repeat(201) });
expect("長すぎる検索語は断られる", !r.ok && r.text.includes("200文字"), r.text);

r = await tool("add_recipe", { recipe: input({ title: `余計な項目の試験${run}`, sources: [], evil: "x", constructor: { a: 1 }, ingredients: undefined, steps: undefined }) }, S);
const stripId = r.data?.id;
r = await tool("add_recipe", { recipe: { ...input({ title: `余計な項目の試験${run}`, sources: [] }), evil: "x", status: "deprecated", author: "takehiro" } }, S);
expect("様式にない項目を付けても登録できる", r.ok, r.text);
x = await tool("get_recipe", { id: r.data?.id }, S);
expect("様式にない項目は捨てられ、作者や状態は書き換えられない", x.ok && !("evil" in x.data.recipe) && !x.data.markdown.includes("evil") && x.data.recipe.author === B && x.data.recipe.status === "published", x.text);
const mine = r.data?.id;
r = await tool("patch_recipe", { id: mine, change_note: "試験", set: { evil2: "x", summary: "直した" } }, S);
x = await tool("get_recipe", { id: mine }, S);
expect("一部だけの変更でも様式にない項目は足せない", x.ok && !x.data.markdown.includes("evil2"), r.text);
r = await tool("patch_recipe", { id: mine, change_note: "あ".repeat(301), set: { summary: "x" } }, S);
expect("長すぎる変更の理由は断られる", !r.ok && r.text.includes("300文字"), r.text);
r = await tool("add_recipe", { recipe: input({ title: "あ".repeat(101), sources: [] }) }, S);
expect("長すぎる題名は断られる", !r.ok, r.text);
r = await tool("add_recipe", { recipe: input({ title: `長いメモ${run}`, sources: [], notes: "あ".repeat(10001) }) }, S);
expect("長すぎるメモは断られる", !r.ok && r.text.includes("notes"), r.text);
r = await tool("add_master_item", { kind: "ingredients", item: { id: `test-x-${run}`, name_ja: ["a"], name_en: {}, category: "spice-herb" } }, S);
expect("名前が文字列でないマスター項目は断られる（落ちない）", !r.ok && !r.text.includes("サーバーの中で"), r.text);
r = await tool("add_master_item", { kind: "ingredients", item: { id: `test-y-${run}`, name_ja: `試験Y${run}`, name_en: `Test Y ${run}`, category: "spice-herb", evil: "x", added_by: "takehiro" } }, S);
x = await tool("list_master", { kind: "ingredients", query: `Test Y ${run}` });
expect("マスター項目も様式にない項目は捨てられ、追加者は書き換えられない", r.ok && x.data.items[0] && !("evil" in x.data.items[0]) && r.data.added.added_by === B && !("evil" in r.data.added), r.text + x.text);

// 1日の上限（招待は10回まで。断られた分も数える）
let last;
for (let i = 0; i < 11; i++) last = await tool("create_invite", { author: `q${run}${i}` }, S);
expect("招待の作成は1日の上限で止まる", !last.ok && last.text.includes("1日10回"), last.text);
last = await tool("create_invite", { author: `qa${run}` }, T);
expect("管理者には1日の上限がない", last.ok, last.text);

console.log(`\n${pass}件成功 / ${fail}件失敗`);
process.exit(fail ? 1 : 0);

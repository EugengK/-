import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { auditStatement } from "../audit";
import type { AppEnv } from "../types";
import { isoDate, nameKey, optionalText, parseBody } from "../validation";

/**
 * 엑셀 올리기: the 재정부 keeps its books in an Excel workbook on a laptop. The browser reads the
 * workbook (the file never leaves the laptop) and sends only the ledger lines here. Every line has
 * a key made from what it says, so the same growing workbook can be uploaded every week and only
 * lines not seen before are added.
 */

const key = z.string().regex(/^xl:[^\n]{3,200}$/, "가져오기 키가 올바르지 않습니다.");
const amount = z.number().int().positive().max(1_000_000_000);

const offeringLine = z
  .object({
    key,
    date: isoDate,
    giver: z.string().max(100).transform((v) => v.normalize("NFC").trim()),
    fund_type_id: z.number().int().positive(),
    amount_cents: amount,
    method: z.enum(["cash", "online"]),
    note: optionalText(300),
  })
  .strict();

const expenseLine = z
  .object({
    key,
    date: isoDate,
    category_id: z.number().int().positive(),
    amount_cents: amount,
    account: z.enum(["cash", "bank"]),
    note: optionalText(300),
  })
  .strict();

// Two statements per line keeps one save request well inside D1's per-request query limit.
const MAX_SAVE = 40;
const MAX_CHECK = 3000;

const checkSchema = z
  .object({
    offerings: z.array(offeringLine).max(MAX_CHECK),
    expenses: z.array(expenseLine).max(MAX_CHECK),
    from: isoDate,
    to: isoDate,
  })
  .strict();

const saveSchema = z
  .object({ offerings: z.array(offeringLine).max(MAX_SAVE), expenses: z.array(expenseLine).max(MAX_SAVE) })
  .strict()
  .refine((b) => b.offerings.length + b.expenses.length <= MAX_SAVE, `한 번에 ${MAX_SAVE}줄까지 저장합니다.`);

type Giver =
  | { kind: "anonymous" }
  | { kind: "member"; member_id: number; member_name: string }
  | { kind: "visitor"; visitor_name: string; reason: "not_found" | "same_name" };

// "현금" / "주일헌금" in the 드린이 column are plate offerings counted without a name, not people.
const ANONYMOUS = new Set(["", "무명", "익명", "무기명", "현금", "주일헌금"]);

/** Who an Excel 드린이 cell means. Couples ("홍길동 & 김영희") count for the first person named. */
function giverResolver(members: { id: number; name: string }[]) {
  const byName = new Map<string, { id: number; name: string }[]>();
  for (const m of members) {
    const k = nameKey(m.name);
    byName.set(k, [...(byName.get(k) ?? []), m]);
  }
  return (raw: string): Giver => {
    const text = raw.trim();
    const key = nameKey(text);
    if (ANONYMOUS.has(key) || /^(무명|익명|무기명)\d+$/.test(key)) return { kind: "anonymous" }; // "무명 1", "무명2"
    const first = text.split(/\s*(?:&|,|\/|\+|및)\s*/)[0] ?? text;
    for (const candidate of [text, first]) {
      const found = byName.get(nameKey(candidate));
      if (found?.length === 1) return { kind: "member", member_id: found[0]!.id, member_name: found[0]!.name };
      if (found && found.length > 1) return { kind: "visitor", visitor_name: text.slice(0, 50), reason: "same_name" };
    }
    return { kind: "visitor", visitor_name: text.slice(0, 50), reason: "not_found" };
  };
}

async function activeMembers(db: D1Database) {
  const { results } = await db.prepare("SELECT id, name FROM members WHERE is_active = 1").all<{ id: number; name: string }>();
  return results;
}

async function requireActive(db: D1Database, table: "fund_types" | "expense_categories", ids: number[], label: string) {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const { results } = await db
    .prepare(`SELECT id FROM ${table} WHERE is_active = 1 AND id IN (${unique.map(() => "?").join(",")})`)
    .bind(...unique)
    .all<{ id: number }>();
  if (results.length !== unique.length) throw new HTTPException(400, { message: `없거나 사용 중지된 ${label}이 있습니다.` });
}

/** Which of these keys are already saved (any status: a cancelled line is not brought back). */
async function savedKeys(db: D1Database, table: "offerings" | "expenses", keys: string[]) {
  const col = table === "offerings" ? "import_key" : "client_key";
  const found = new Set<string>();
  for (let i = 0; i < keys.length; i += 90) {
    const part = keys.slice(i, i + 90);
    if (!part.length) continue;
    const { results } = await db
      .prepare(`SELECT ${col} AS k FROM ${table} WHERE ${col} IN (${part.map(() => "?").join(",")})`)
      .bind(...part)
      .all<{ k: string }>();
    for (const r of results) found.add(r.k);
  }
  return found;
}

export const importRoutes = new Hono<AppEnv>();

/** Preview: nothing is written. Says which lines are new, who each giver is, and what was removed from the file. */
importRoutes.post("/check", async (c) => {
  const body = await parseBody(c, checkSchema);
  const db = c.env.DB;
  if (body.from > body.to) throw new HTTPException(400, { message: "기간이 올바르지 않습니다." });
  const resolve = giverResolver(await activeMembers(db));
  const haveOfferings = await savedKeys(db, "offerings", body.offerings.map((o) => o.key));
  const haveExpenses = await savedKeys(db, "expenses", body.expenses.map((e) => e.key));

  // Lines saved from an earlier upload, in the file's date range, that the file no longer has
  // (deleted or changed in Excel). Shown so a person can cancel them; never cancelled silently.
  const fileOfferingKeys = new Set(body.offerings.map((o) => o.key));
  const fileExpenseKeys = new Set(body.expenses.map((e) => e.key));
  const { results: oldOfferings } = await db
    .prepare(
      `SELECT o.id, o.import_key, o.offering_date, f.name AS fund_type_name, o.amount_cents, o.method,
              COALESCE(m.name, o.visitor_name) AS giver
       FROM offerings o JOIN fund_types f ON f.id = o.fund_type_id LEFT JOIN members m ON m.id = o.member_id
       WHERE o.import_key IS NOT NULL AND o.status = 'active' AND o.offering_date BETWEEN ? AND ?`,
    )
    .bind(body.from, body.to)
    .all<{ id: number; import_key: string; offering_date: string; fund_type_name: string; amount_cents: number; method: string; giver: string | null }>();
  const { results: oldExpenses } = await db
    .prepare(
      `SELECT e.id, e.client_key, e.expense_date, c.name AS category_name, e.total_cents, e.note
       FROM expenses e LEFT JOIN expense_categories c ON c.id = e.category_id
       WHERE e.client_key LIKE 'xl:%' AND e.status != 'void' AND e.expense_date BETWEEN ? AND ?`,
    )
    .bind(body.from, body.to)
    .all<{ id: number; client_key: string; expense_date: string; category_name: string | null; total_cents: number; note: string | null }>();

  return c.json({
    offerings: body.offerings.map((o) => ({ key: o.key, exists: haveOfferings.has(o.key), giver: resolve(o.giver) })),
    expenses: body.expenses.map((e) => ({ key: e.key, exists: haveExpenses.has(e.key) })),
    gone: {
      offerings: oldOfferings.filter((r) => !fileOfferingKeys.has(r.import_key)).map(({ import_key: _k, ...r }) => r),
      expenses: oldExpenses.filter((r) => !fileExpenseKeys.has(r.client_key)).map(({ client_key: _k, ...r }) => r),
    },
  });
});

/** Saves lines; a line whose key is already saved is skipped, so a repeated or retried save adds nothing twice. */
importRoutes.post("/save", async (c) => {
  const body = await parseBody(c, saveSchema);
  const db = c.env.DB;
  const user = c.get("user");
  await requireActive(db, "fund_types", body.offerings.map((o) => o.fund_type_id), "헌금 종류");
  await requireActive(db, "expense_categories", body.expenses.map((e) => e.category_id), "지출 항목");
  const resolve = giverResolver(await activeMembers(db));

  const statements: D1PreparedStatement[] = [];
  for (const o of body.offerings) {
    const g = resolve(o.giver);
    const row = {
      offering_date: o.date,
      fund_type_id: o.fund_type_id,
      amount_cents: o.amount_cents,
      method: o.method,
      member_id: g.kind === "member" ? g.member_id : null,
      visitor_name: g.kind === "visitor" ? g.visitor_name : null,
      // Keep the cell as written when it named more than the matched person (e.g. a couple).
      note: [g.kind === "member" && nameKey(o.giver) !== nameKey(g.member_name) ? `드린이: ${o.giver}` : null, o.note]
        .filter(Boolean)
        .join(" · ")
        .slice(0, 300) || null,
      source: "엑셀",
    };
    statements.push(
      db
        .prepare(
          `INSERT INTO offerings (offering_date, fund_type_id, amount_cents, method, member_id, visitor_name, note, created_by, import_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (import_key) WHERE import_key IS NOT NULL DO NOTHING`,
        )
        .bind(row.offering_date, row.fund_type_id, row.amount_cents, row.method, row.member_id, row.visitor_name, row.note, user.id, o.key),
      auditStatement(db, user, "create", "offerings", "last_insert", undefined, row, true),
    );
  }
  const categories = new Map<number, string>();
  if (body.expenses.length) {
    const { results } = await db.prepare("SELECT id, name FROM expense_categories").all<{ id: number; name: string }>();
    for (const r of results) categories.set(r.id, r.name);
  }
  for (const e of body.expenses) {
    const row = {
      expense_date: e.date,
      vendor: (e.note ?? categories.get(e.category_id) ?? "엑셀").slice(0, 100),
      category_id: e.category_id,
      total_cents: e.amount_cents,
      account: e.account,
      note: e.note ?? null,
      status: "confirmed",
      source: "엑셀",
    };
    statements.push(
      db
        .prepare(
          `INSERT INTO expenses (expense_date, vendor, total_cents, gst_cents, account, category_id, note, status, created_by, client_key)
           VALUES (?, ?, ?, 0, ?, ?, ?, 'confirmed', ?, ?)
           ON CONFLICT (client_key) WHERE client_key IS NOT NULL DO NOTHING`,
        )
        .bind(row.expense_date, row.vendor, row.total_cents, row.account, row.category_id, row.note, user.id, e.key),
      auditStatement(db, user, "create", "expenses", "last_insert", undefined, row, true),
    );
  }
  if (!statements.length) return c.json({ added: 0, skipped: 0 });
  const results = await db.batch(statements);
  const added = results.filter((_, i) => i % 2 === 0).reduce((n, r) => n + (r.meta.changes > 0 ? 1 : 0), 0);
  return c.json({ added, skipped: statements.length / 2 - added });
});

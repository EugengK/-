import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { auditStatement } from "../audit";
import type { AppEnv } from "../types";
import { isUniqueViolation, name, parseBody } from "../validation";

interface LookupRow {
  id: number;
  name: string;
  sort_order: number;
  is_active: number;
  parent_id?: number | null;
}

const parentId = z.number().int().positive().nullable().optional();

const createSchema = z
  .object({ name, sort_order: z.number().int().min(0).max(9999).optional(), parent_id: parentId })
  .strict();

const updateSchema = z
  .object({
    name: name.optional(),
    sort_order: z.number().int().min(0).max(9999).optional(),
    is_active: z.boolean().optional(),
    parent_id: parentId,
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, "바꿀 내용을 입력하세요.");

/**
 * CRUD-lite for simple named lists (offering types, departments, expense categories).
 * `table` is always a hard-coded constant from this codebase, never request input.
 */
export function lookupRoutes(table: "fund_types" | "departments" | "expense_categories") {
  const app = new Hono<AppEnv>();
  // Only expense categories nest (세부 항목); the other lists are flat.
  const nests = table === "expense_categories";
  const cols = nests ? "id, name, sort_order, is_active, parent_id" : "id, name, sort_order, is_active";

  /** A parent must be an existing top-level category (one level of nesting only). */
  async function checkParent(db: D1Database, parent: number | null | undefined, self?: number) {
    if (parent == null) return;
    if (!nests) throw new HTTPException(400, { message: "이 목록에는 세부 항목을 둘 수 없습니다." });
    if (parent === self) throw new HTTPException(400, { message: "자기 자신 아래에 둘 수 없습니다." });
    const row = await db.prepare("SELECT parent_id FROM expense_categories WHERE id = ?").bind(parent).first<{ parent_id: number | null }>();
    if (!row) throw new HTTPException(400, { message: "큰 항목을 찾을 수 없습니다." });
    if (row.parent_id != null) throw new HTTPException(400, { message: "세부 항목 아래에는 다시 세부 항목을 둘 수 없습니다." });
    if (self !== undefined) {
      const child = await db.prepare("SELECT 1 FROM expense_categories WHERE parent_id = ? LIMIT 1").bind(self).first();
      if (child) throw new HTTPException(400, { message: "세부 항목이 있는 항목은 다른 항목 아래로 옮길 수 없습니다." });
    }
  }

  app.get("/", async (c) => {
    const all = c.req.query("include_inactive") === "1";
    const { results } = await c.env.DB.prepare(
      `SELECT ${cols} FROM ${table}
       ${all ? "" : "WHERE is_active = 1"} ORDER BY sort_order, id`,
    ).all<LookupRow>();
    return c.json(results.map((r) => ({ ...r, is_active: r.is_active === 1 })));
  });

  app.post("/", async (c) => {
    const body = await parseBody(c, createSchema);
    const sortOrder = body.sort_order ?? 0;
    await checkParent(c.env.DB, body.parent_id);
    const parent = nests ? (body.parent_id ?? null) : undefined;
    try {
      // The SELECT must come before the audit INSERT, which moves last_insert_rowid() on.
      const [, created] = await c.env.DB.batch([
        nests
          ? c.env.DB.prepare(`INSERT INTO ${table} (name, sort_order, parent_id) VALUES (?, ?, ?)`).bind(body.name, sortOrder, parent)
          : c.env.DB.prepare(`INSERT INTO ${table} (name, sort_order) VALUES (?, ?)`).bind(body.name, sortOrder),
        c.env.DB.prepare(`SELECT ${cols} FROM ${table} WHERE id = last_insert_rowid()`),
        auditStatement(c.env.DB, c.get("user"), "create", table, "last_insert", undefined, {
          name: body.name,
          sort_order: sortOrder,
          ...(nests ? { parent_id: parent } : {}),
        }),
      ]);
      const row = created!.results[0] as LookupRow;
      return c.json({ ...row, is_active: row.is_active === 1 }, 201);
    } catch (err) {
      if (isUniqueViolation(err)) throw new HTTPException(409, { message: "이미 있는 이름입니다." });
      throw err;
    }
  });

  app.patch("/:id{[0-9]+}", async (c) => {
    const id = Number(c.req.param("id"));
    const body = await parseBody(c, updateSchema);
    const before = await c.env.DB.prepare(`SELECT ${cols} FROM ${table} WHERE id = ?`)
      .bind(id)
      .first<LookupRow>();
    if (!before) throw new HTTPException(404, { message: "찾을 수 없습니다." });
    if (body.parent_id !== undefined) await checkParent(c.env.DB, body.parent_id, id);
    const parent = nests ? (body.parent_id === undefined ? (before.parent_id ?? null) : body.parent_id) : undefined;

    const next = {
      name: body.name ?? before.name,
      sort_order: body.sort_order ?? before.sort_order,
      is_active: body.is_active === undefined ? before.is_active : body.is_active ? 1 : 0,
    };
    let applied: number;
    try {
      // Only applies if the row still has the values we read, so a concurrent edit can't be
      // silently overwritten (and the audit "before" is always accurate).
      const [updated] = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE ${table} SET name = ?, sort_order = ?, is_active = ?${nests ? ", parent_id = ?" : ""}
           WHERE id = ? AND name = ? AND sort_order = ? AND is_active = ?`,
        ).bind(
          next.name,
          next.sort_order,
          next.is_active,
          ...(nests ? [parent] : []),
          id,
          before.name,
          before.sort_order,
          before.is_active,
        ),
        auditStatement(c.env.DB, c.get("user"), "update", table, id, before, { id, ...next, ...(nests ? { parent_id: parent } : {}) }, true),
      ]);
      applied = updated!.meta.changes;
    } catch (err) {
      if (isUniqueViolation(err)) throw new HTTPException(409, { message: "이미 있는 이름입니다." });
      throw err;
    }
    if (applied === 0) {
      throw new HTTPException(409, { message: "다른 사람이 먼저 수정했습니다. 새로고침 후 다시 시도하세요." });
    }
    return c.json({ id, name: next.name, sort_order: next.sort_order, is_active: next.is_active === 1, ...(nests ? { parent_id: parent } : {}) });
  });

  return app;
}

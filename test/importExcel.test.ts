import { beforeEach, describe, expect, it } from "vitest";
import { EDITOR, PASTOR, call, db, json, resetDb } from "./helpers";

const count = async (sql: string) => (await db.prepare(sql).first<{ n: number }>())!.n;

async function setup() {
  const kim = await json(await call("POST", "/api/members", { as: PASTOR, body: { name: "김철수" } }));
  await call("POST", "/api/members", { as: PASTOR, body: { name: "이영희" } });
  await call("POST", "/api/members", { as: PASTOR, body: { name: "이영희" } });
  const car = await json(await call("POST", "/api/expense-categories", { as: PASTOR, body: { name: "차량관리" } }));
  return { kim, car };
}

const offering = (key: string, giver: string, amount = 10000, extra: Record<string, unknown> = {}) => ({
  key: `xl:o:${key}`,
  date: "2026-11-08",
  giver,
  fund_type_id: 1,
  amount_cents: amount,
  method: "cash",
  note: null,
  ...extra,
});

describe("엑셀 올리기", () => {
  beforeEach(resetDb);

  it("previews without writing, matches givers, then saves only new lines", async () => {
    const { kim, car } = await setup();
    const lines = {
      offerings: [offering("1", "김철수 & 박영자"), offering("2", "무명", 16000), offering("3", "이영희"), offering("4", "홍길동", 5000, { note: "방문" })],
      expenses: [{ key: "xl:e:1", date: "2026-11-08", category_id: car.id, amount_cents: 15090, account: "cash", note: "주유" }],
    };
    const check = await json(await call("POST", "/api/import/check", { as: EDITOR, body: { ...lines, from: "2026-11-01", to: "2026-11-30" } }));
    expect(check.offerings.map((o: any) => o.giver.kind)).toEqual(["member", "anonymous", "visitor", "visitor"]);
    expect(check.offerings[0].giver.member_id).toBe(kim.id);
    expect(check.offerings[2].giver.reason).toBe("same_name");
    expect(await count("SELECT COUNT(*) AS n FROM offerings")).toBe(0);

    const saved = await json(await call("POST", "/api/import/save", { as: EDITOR, body: lines }));
    expect(saved).toEqual({ added: 5, skipped: 0 });
    const row = await db.prepare("SELECT member_id, note FROM offerings WHERE import_key = 'xl:o:1'").first<any>();
    expect(row).toEqual({ member_id: kim.id, note: "드린이: 김철수 & 박영자" });
    expect(await count("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'create'")).toBeGreaterThanOrEqual(5);

    // The same file again (next week, plus one new line): only the new line is added.
    const again = { ...lines, offerings: [...lines.offerings, offering("5", "김철수", 2000)] };
    expect(await json(await call("POST", "/api/import/save", { as: EDITOR, body: again }))).toEqual({ added: 1, skipped: 5 });
    const check2 = await json(await call("POST", "/api/import/check", { as: EDITOR, body: { ...again, from: "2026-11-01", to: "2026-11-30" } }));
    expect(check2.offerings.every((o: any) => o.exists)).toBe(true);
  });

  it("treats unnamed plate offerings (현금, 주일헌금) as anonymous, not as visitors", async () => {
    await setup();
    const lines = { offerings: [offering("1", "현금", 32500), offering("2", "주일헌금", 21000), offering("3", "주일학교", 1700), offering("4", "무명 1"), offering("5", "무명2")], expenses: [] };
    const check = await json(await call("POST", "/api/import/check", { as: EDITOR, body: { ...lines, from: "2026-11-01", to: "2026-11-30" } }));
    expect(check.offerings.map((o: any) => o.giver.kind)).toEqual(["anonymous", "anonymous", "visitor", "anonymous", "anonymous"]);
  });

  it("lists lines that were removed or changed in the file, without touching them", async () => {
    const { car } = await setup();
    const lines = { offerings: [offering("1", "김철수"), offering("2", "무명")], expenses: [{ key: "xl:e:1", date: "2026-11-08", category_id: car.id, amount_cents: 500, account: "cash", note: null }] };
    await call("POST", "/api/import/save", { as: EDITOR, body: lines });
    const check = await json(
      await call("POST", "/api/import/check", { as: EDITOR, body: { offerings: [offering("1", "김철수")], expenses: [], from: "2026-11-01", to: "2026-11-30" } }),
    );
    expect(check.gone.offerings).toHaveLength(1);
    expect(check.gone.offerings[0]).toMatchObject({ amount_cents: 10000, giver: null });
    expect(check.gone.expenses).toHaveLength(1);
    expect(await count("SELECT COUNT(*) AS n FROM offerings WHERE status = 'active'")).toBe(2);
  });

  it("only finance editors import; bad keys and inactive lists are refused", async () => {
    const body = { offerings: [offering("1", "무명")], expenses: [] };
    expect((await call("POST", "/api/import/save", { as: PASTOR, body })).status).toBe(403);
    expect((await call("POST", "/api/import/save", { as: EDITOR, body: { offerings: [{ ...offering("1", "무명"), key: "bad" }], expenses: [] } })).status).toBe(400);
    expect((await call("POST", "/api/import/save", { as: EDITOR, body: { offerings: [offering("1", "무명", 100, { fund_type_id: 999 })], expenses: [] } })).status).toBe(400);
  });

  it("expense categories can have one level of 세부 항목, managed by the pastor", async () => {
    const car = await json(await call("POST", "/api/expense-categories", { as: PASTOR, body: { name: "차량관리" } }));
    const fuel = await json(await call("POST", "/api/expense-categories", { as: PASTOR, body: { name: "주유", parent_id: car.id } }));
    expect(fuel.parent_id).toBe(car.id);
    expect((await call("POST", "/api/expense-categories", { as: PASTOR, body: { name: "휘발유", parent_id: fuel.id } })).status).toBe(400);
    expect((await call("PATCH", `/api/expense-categories/${car.id}`, { as: PASTOR, body: { parent_id: fuel.id } })).status).toBe(400);
    expect((await call("POST", "/api/fund-types", { as: PASTOR, body: { name: "x", parent_id: 1 } })).status).toBe(400);
    const list = await json(await call("GET", "/api/expense-categories", { as: EDITOR }));
    expect(list.find((c: any) => c.id === fuel.id).parent_id).toBe(car.id);
  });
});

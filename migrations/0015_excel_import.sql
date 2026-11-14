-- 엑셀 올리기 (재정부 장부 파일 → 앱).
-- Each imported row carries a key built from what the Excel line says, so uploading the same,
-- growing workbook every week adds only the new lines. Expenses reuse their client_key column.
ALTER TABLE offerings ADD COLUMN import_key TEXT;
CREATE UNIQUE INDEX offerings_import_key ON offerings (import_key) WHERE import_key IS NOT NULL;

-- 세부 지출 항목: a category may sit under a bigger one (e.g. 차량관리 > 주유).
ALTER TABLE expense_categories ADD COLUMN parent_id INTEGER REFERENCES expense_categories (id);

-- The 재정부 workbook's expense items, so its sheet maps onto the app from the first upload.
INSERT OR IGNORE INTO expense_categories (name, sort_order) VALUES
  ('담임목사 사례비', 10), ('주방용품 및 탕비비', 20), ('사무용품', 30), ('차량관리', 40),
  ('선교비', 50), ('대외비', 60), ('담임목사 활동비', 70), ('공과금', 80);

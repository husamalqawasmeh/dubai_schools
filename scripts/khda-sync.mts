/**
 * Turns a KHDA refresh into targeted SQL for D1, instead of seed-d1's
 * DELETE-and-reload, which would cascade away fee sheets, news links and
 * supplier rows.
 *
 *   npm run seed:schools                 # refresh src/data/schools.json
 *   node scripts/khda-sync.mts           # diff vs the committed file, write .khda-sync.sql
 *   npx wrangler d1 execute dubai-schools --remote --file=.khda-sync.sql
 *
 * Only columns that changed are written. New schools are inserted, schools
 * KHDA no longer lists are marked delisted (never deleted), and slugs are
 * never touched so URLs stay put. Admin overrides apply at read time, so they
 * survive this.
 */
import { readFile, writeFile } from "node:fs/promises";
import { execSync } from "node:child_process";

interface School {
  slug: string; name: string; area: string; curricula: string[];
  khdaRating: string; feeMinAED: number; feeMaxAED: number; feeNote: string;
  gradeRange: string; website: string; address: string; description: string;
  khdaId: string; phone?: string;
}

const before: School[] = JSON.parse(execSync("git show HEAD:src/data/schools.json", { encoding: "utf8", maxBuffer: 1 << 26 }));
const after: School[] = JSON.parse(await readFile("src/data/schools.json", "utf8"));

const s = (v: unknown): string =>
  v === undefined || v === null || v === "" ? "NULL" : `'${String(v).replace(/'/g, "''")}'`;
const n = (v: number | undefined): string => (!v ? "NULL" : String(Math.round(v)));
const feeYear = (note: string) => note?.match(/(\d{4}-\d{4})/)?.[1] ?? null;

/** JSON field -> [column, SQL value]. fee_note also drives fee_year. */
const cols = (x: School): Record<string, [string, string][]> => ({
  name: [["name", s(x.name)]],
  area: [["area", s(x.area)]],
  curricula: [["curricula", s(JSON.stringify(x.curricula))]],
  khdaRating: [["khda_rating", s(x.khdaRating)]],
  feeMinAED: [["fee_min_aed", n(x.feeMinAED)]],
  feeMaxAED: [["fee_max_aed", n(x.feeMaxAED)]],
  feeNote: [["fee_note", s(x.feeNote)], ["fee_year", s(feeYear(x.feeNote))]],
  gradeRange: [["grade_range", s(x.gradeRange)]],
  website: [["website", s(x.website)]],
  phone: [["phone", s(x.phone)]],
  address: [["address", s(x.address)]],
  description: [["description", s(x.description)]],
});

const now = new Date().toISOString();
const old = new Map(before.map((x) => [x.khdaId, x]));
const cur = new Set(after.map((x) => x.khdaId));
const sql: string[] = [];
const report: string[] = [];

for (const x of after) {
  const o = old.get(x.khdaId);
  if (!o) {
    const c = Object.values(cols(x)).flat();
    sql.push(
      `INSERT INTO schools (khda_id, slug, ${c.map((p) => p[0]).join(", ")}, first_seen_at, last_seen_at, updated_at)` +
        ` VALUES (${s(x.khdaId)}, ${s(x.slug)}, ${c.map((p) => p[1]).join(", ")}, ${s(now)}, ${s(now)}, ${s(now)})` +
        ` ON CONFLICT(khda_id) DO UPDATE SET delisted_at = NULL, last_seen_at = excluded.last_seen_at;`
    );
    report.push(`+ ${x.name} (${x.area})`);
    continue;
  }
  const changed = (Object.keys(cols(x)) as (keyof School)[]).filter(
    (k) => JSON.stringify(o[k] ?? "") !== JSON.stringify(x[k] ?? "")
  );
  if (!changed.length) continue;
  const set = changed.flatMap((k) => cols(x)[k]).map(([c, v]) => `${c} = ${v}`);
  sql.push(`UPDATE schools SET ${set.join(", ")}, last_seen_at = ${s(now)}, updated_at = ${s(now)} WHERE khda_id = ${s(x.khdaId)};`);
  report.push(`* ${x.name}: ${changed.join(", ")}`);
}

for (const o of before) {
  if (cur.has(o.khdaId)) continue;
  sql.push(`UPDATE schools SET delisted_at = ${s(now)}, updated_at = ${s(now)} WHERE khda_id = ${s(o.khdaId)} AND delisted_at IS NULL;`);
  report.push(`- ${o.name} (delisted)`);
}

await writeFile(".khda-sync.sql", sql.join("\n") + "\n", "utf8");
console.log(report.join("\n") || "No changes.");
console.log(`\n${sql.length} statements -> .khda-sync.sql`);

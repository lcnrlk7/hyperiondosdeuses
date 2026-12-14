// One-off runner that applies the project's SQL migrations, in a safe order,
// against whatever database DATABASE_URL currently points to. Intended for
// bootstrapping a brand-new (empty) Postgres/Neon database with the full
// schema. Safe to re-run: every migration file uses IF NOT EXISTS / ON
// CONFLICT guards.
import fs from "node:fs"
import path from "node:path"
import postgres from "postgres"

const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) {
  console.error("[migrate] DATABASE_URL nao configurada")
  process.exit(1)
}

const scriptsDir = path.dirname(new URL(import.meta.url).pathname)

// Canonical order: base Neon schema first, then additive migrations in the
// order they were introduced. Legacy/duplicate/secret-bearing files are
// intentionally excluded (see notes below).
const MIGRATION_FILES = [
  "001_create_tables.sql",
  "setup-blacklist-tables.sql",
  "008_add_blacklist_fields.sql",
  // 010-add-kyc-documents.sql foi excluido: e um artefato do Supabase (RLS com
  // auth.uid()) de quando o app ainda usava auth.users; a tabela kyc_documents
  // e suas colunas ja sao criadas por 001_create_tables.sql para a auth custom
  // (bcrypt + JWT) que o app usa hoje.
  "015_update_acquirers.sql",
  "016_seed_medusa_online_acquirers.sql",
  "021-checkout-system.sql",
  "022-checkout-custom-domain.sql",
  "023-admin-logs.sql",
  "032-add-withdrawal-fee-column.sql",
  "041-fix-missing-acquirer-columns.sql",
  "033_update_medusa_online_keys.sql",
  "034_set_medusa_online_webhook_secret.sql",
  "035_add_announcement_notification_type.sql",
  "040-affiliates-system.sql",
  "add-acquirer-withdrawal-id.sql",
  "create-user-rewards-table.sql",
]

const sql = postgres(DATABASE_URL, { max: 1 })

const results = []

for (const file of MIGRATION_FILES) {
  const filePath = path.join(scriptsDir, file)
  if (!fs.existsSync(filePath)) {
    results.push({ file, status: "missing" })
    continue
  }
  const content = fs.readFileSync(filePath, "utf8")
  try {
    await sql.unsafe(content)
    results.push({ file, status: "ok" })
  } catch (error) {
    results.push({ file, status: "error", message: error.message })
  }
}

console.log("\n[migrate] Resultado:")
for (const r of results) {
  if (r.status === "ok") console.log(`  OK    ${r.file}`)
  else if (r.status === "missing") console.log(`  SKIP  ${r.file} (nao encontrado)`)
  else console.log(`  ERRO  ${r.file}: ${r.message}`)
}

const tables = await sql`
  SELECT table_name FROM information_schema.tables
  WHERE table_schema = 'public' ORDER BY table_name
`
console.log(`\n[migrate] Tabelas no banco (${tables.length}):`)
console.log(tables.map((t) => t.table_name).join(", "))

await sql.end()

const hasErrors = results.some((r) => r.status === "error")
process.exit(hasErrors ? 1 : 0)

-- Migration 041: corrige colunas que o codigo da aplicacao usa em `acquirers`
-- mas que nenhuma migracao anterior criava (bug pre-existente).
-- Ver app/api/admin/acquirers/route.ts e app/api/admin/acquirers/webhook/route.ts

ALTER TABLE acquirers ADD COLUMN IF NOT EXISTS fee_is_percentage BOOLEAN DEFAULT TRUE;
ALTER TABLE acquirers ADD COLUMN IF NOT EXISTS withdrawal_fee_is_percentage BOOLEAN DEFAULT FALSE;
ALTER TABLE acquirers ADD COLUMN IF NOT EXISTS min_deposit DECIMAL(15, 2) DEFAULT 0;
ALTER TABLE acquirers ADD COLUMN IF NOT EXISTS min_withdrawal DECIMAL(15, 2) DEFAULT 0;
ALTER TABLE acquirers ADD COLUMN IF NOT EXISTS max_withdrawal DECIMAL(15, 2);
ALTER TABLE acquirers ADD COLUMN IF NOT EXISTS daily_limit DECIMAL(15, 2);
-- SECURITY: webhook_secret nunca deve ser preenchido aqui com um valor fixo;
-- e gerado dinamicamente pelo fluxo autenticado de admin (ver webhook/route.ts).
ALTER TABLE acquirers ADD COLUMN IF NOT EXISTS webhook_secret TEXT;
ALTER TABLE acquirers ADD COLUMN IF NOT EXISTS webhook_registered_at TIMESTAMPTZ;

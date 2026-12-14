-- Adiciona colunas que existem no schema original (scripts/001-create-tables.sql
-- e uso no codigo) mas estavam faltando neste banco Postgres recem-conectado.
-- route_type e usado para decidir a rota de adquirente/taxas do usuario.
-- avatar_url guarda a foto de perfil (padrao aleatorio ou upload).

ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS route_type VARCHAR(50) DEFAULT 'black',
  ADD COLUMN IF NOT EXISTS avatar_url TEXT,
  ADD COLUMN IF NOT EXISTS acquirer_id UUID REFERENCES acquirers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS auto_retry_acquirer BOOLEAN DEFAULT false;

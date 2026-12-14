-- Adiciona campos de margem de lucro (markup) da Hyperion por cima do custo
-- real cobrado pela adquirente (ex.: VortexPag). Isso permite configurar a
-- taxa de custo real (o que a adquirente cobra da Hyperion) separada da
-- margem que a Hyperion soma por cima para garantir lucro em cada transacao.
ALTER TABLE acquirers
  ADD COLUMN IF NOT EXISTS deposit_markup_percentage NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS deposit_markup_fixed NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS withdrawal_markup NUMERIC DEFAULT 0;

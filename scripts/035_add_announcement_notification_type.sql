-- Permite o tipo "announcement" (card de ADMINISTRAÇÃO em destaque) e regulariza
-- os tipos "reward"/"transaction" que a UI de admin já oferecia mas o CHECK antigo
-- rejeitava (causando erro 500 ao enviar).
ALTER TABLE user_notifications DROP CONSTRAINT IF EXISTS user_notifications_type_check;

ALTER TABLE user_notifications
  ADD CONSTRAINT user_notifications_type_check
  CHECK (type = ANY (ARRAY[
    'info'::text,
    'success'::text,
    'warning'::text,
    'error'::text,
    'reward'::text,
    'transaction'::text,
    'announcement'::text
  ]));

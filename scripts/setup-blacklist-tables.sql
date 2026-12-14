-- Tabelas de blacklist/antifraude, na forma que app/api/admin/blacklist/*
-- e app/api/check-ip/route.ts realmente esperam (ver setup/route.ts).
CREATE TABLE IF NOT EXISTS blacklist (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type VARCHAR(20) NOT NULL CHECK (type IN ('cpf', 'ip', 'email', 'device', 'phone')),
  value VARCHAR(255) NOT NULL,
  reason VARCHAR(500) NOT NULL,
  notes TEXT,
  user_id UUID,
  blocked_by UUID,
  is_active BOOLEAN DEFAULT true,
  expires_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_blacklist_type_value ON blacklist(type, value);
CREATE INDEX IF NOT EXISTS idx_blacklist_active ON blacklist(is_active) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS blacklist_hits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  blacklist_id UUID REFERENCES blacklist(id) ON DELETE CASCADE,
  ip VARCHAR(45),
  user_agent TEXT,
  path VARCHAR(500),
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_blacklist_hits_date ON blacklist_hits(created_at);

CREATE TABLE IF NOT EXISTS blocked_ips (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ip_address VARCHAR(45) UNIQUE NOT NULL,
  reason VARCHAR(500),
  blocked_at TIMESTAMP DEFAULT NOW()
);

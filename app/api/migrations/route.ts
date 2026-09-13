import { NextResponse } from "next/server";
import { sql } from "@/lib/db";

export async function GET() {
  try {
    const results: string[] = [];

    // Dropar tabela antiga se existir com estrutura errada e recriar
    await sql`DROP TABLE IF EXISTS push_subscriptions CASCADE`;
    
    // Criar tabela push_subscriptions com user_id como TEXT (UUID string)
    await sql`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        user_agent TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, endpoint)
      )
    `;
    results.push("push_subscriptions table recreated with correct structure");

    // Adicionar coluna push_subscription em profiles se nao existir
    await sql`
      ALTER TABLE profiles 
      ADD COLUMN IF NOT EXISTS push_subscription JSONB
    `;
    results.push("profiles.push_subscription column added");

    // Adicionar colunas de bloqueio de usuario
    await sql`ALTER TABLE profiles ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN DEFAULT false`;
    await sql`ALTER TABLE profiles ADD COLUMN IF NOT EXISTS block_reason TEXT`;
    await sql`ALTER TABLE profiles ADD COLUMN IF NOT EXISTS blocked_at TIMESTAMP`;
    results.push("profiles.is_blocked, block_reason, blocked_at columns added");

    // Adicionar coluna notifications_push em profiles se nao existir
    await sql`
      ALTER TABLE profiles 
      ADD COLUMN IF NOT EXISTS notifications_push BOOLEAN DEFAULT false
    `;
    results.push("profiles.notifications_push column added");

    // Adicionar coluna require_address em checkouts se nao existir
    await sql`
      ALTER TABLE checkouts 
      ADD COLUMN IF NOT EXISTS require_address BOOLEAN DEFAULT false
    `;
    results.push("checkouts.require_address column added");

    // Adicionar coluna custom_fixed_fee em profiles se nao existir
    await sql`
      ALTER TABLE profiles 
      ADD COLUMN IF NOT EXISTS custom_fixed_fee NUMERIC(10,2) DEFAULT NULL
    `;
    results.push("profiles.custom_fixed_fee column added");

    return NextResponse.json({
      success: true,
      message: "Todas as migracoes aplicadas com sucesso",
      migrations: results,
    });
  } catch (error) {
    console.error("[Migrations] Erro:", error);
    return NextResponse.json(
      { error: "Erro ao aplicar migracoes", details: String(error) },
      { status: 500 }
    );
  }
}

import { verifyAdmin, accessDeniedResponse } from "@/lib/admin-auth";
import { sql } from "@/lib/db";
import { NextResponse } from "next/server";
import { randomBytes } from "crypto";
import { recordAuditLog } from "@/lib/audit-logger";

export async function GET() {
  try {
    const acquirers = await sql`
      SELECT * FROM acquirers ORDER BY priority ASC
    `;

    return NextResponse.json({ acquirers });
  } catch (error) {
    console.error("[v0] Error:", error);
    return NextResponse.json({ error: "Erro interno" }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  try {
    const body = await request.json();
    const { id, action, data } = body;

    if (action === "toggle") {
      const acquirerResult = await sql`
        SELECT is_active FROM acquirers WHERE id = ${id}
      `;

      const isActive = acquirerResult[0]?.is_active;

      await sql`
        UPDATE acquirers SET is_active = ${!isActive}, updated_at = NOW() WHERE id = ${id}
      `;

      return NextResponse.json({ success: true });
    }

    if (action === "update") {
      await sql`
        UPDATE acquirers 
        SET name = COALESCE(${data.name}, name),
            api_url = COALESCE(${data.api_url}, api_url),
            api_key = COALESCE(${data.api_key}, api_key),
            api_secret = COALESCE(${data.api_secret}, api_secret),
            fee_percentage = COALESCE(${data.fee_percentage}, fee_percentage),
            fixed_fee = COALESCE(${data.fixed_fee}, fixed_fee),
            fee_is_percentage = COALESCE(${data.fee_is_percentage}, fee_is_percentage),
            withdrawal_fee = COALESCE(${data.withdrawal_fee}, withdrawal_fee),
            withdrawal_fee_is_percentage = COALESCE(${data.withdrawal_fee_is_percentage}, withdrawal_fee_is_percentage),
            deposit_markup_percentage = COALESCE(${data.deposit_markup_percentage}, deposit_markup_percentage),
            deposit_markup_fixed = COALESCE(${data.deposit_markup_fixed}, deposit_markup_fixed),
            withdrawal_markup = COALESCE(${data.withdrawal_markup}, withdrawal_markup),
            min_deposit = COALESCE(${data.min_deposit}, min_deposit),
            min_withdrawal = COALESCE(${data.min_withdrawal}, min_withdrawal),
            max_withdrawal = COALESCE(${data.max_withdrawal}, max_withdrawal),
            daily_limit = COALESCE(${data.daily_limit}, daily_limit),
            route_type = COALESCE(${data.route_type}, route_type),
            company_id = COALESCE(${data.company_id ?? null}, company_id),
            max_ticket = COALESCE(${data.max_ticket ?? null}, max_ticket),
            badge = COALESCE(${data.badge ?? null}, badge),
            is_selectable = COALESCE(${data.is_selectable ?? null}, is_selectable),
            updated_at = NOW()
        WHERE id = ${id}
      `;

      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: "Ação inválida" }, { status: 400 });
  } catch (error) {
    console.error("[v0] Error:", error);
    return NextResponse.json({ error: "Erro interno" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const id = crypto.randomUUID();

    // Gerar código a partir do nome se não fornecido
    const code = body.code || body.name.toLowerCase().replace(/[^a-z0-9]/g, "_");

    // Detecta adquirentes da liquidante Medusa Online (Bearer / api.medusapayments.online)
    const isMedusaOnlineAcquirer =
      String(code).startsWith("medusa_online") ||
      String(body.api_url || "").toLowerCase().includes("medusapayments.online");

    // Para Medusa Online, geramos um webhook_secret desde o cadastro para que
    // o registro automatico e a verificacao HMAC funcionem sem passos extras.
    const webhookSecret = isMedusaOnlineAcquirer ? randomBytes(32).toString("hex") : null;

    const result = await sql`
      INSERT INTO acquirers (id, name, code, api_url, api_key, api_secret, fee_percentage, fixed_fee, fee_is_percentage, withdrawal_fee, withdrawal_fee_is_percentage, deposit_markup_percentage, deposit_markup_fixed, withdrawal_markup, min_deposit, min_withdrawal, max_withdrawal, daily_limit, route_type, is_active, company_id, max_ticket, badge, is_selectable, webhook_secret, created_at, updated_at)
      VALUES (
        ${id},
        ${body.name},
        ${code},
        ${body.api_url},
        ${body.api_key},
        ${body.api_secret},
        ${body.fee_percentage || 0},
        ${body.fixed_fee || 0},
        ${body.fee_is_percentage ?? true},
        ${body.withdrawal_fee || 0},
        ${body.withdrawal_fee_is_percentage ?? false},
        ${body.deposit_markup_percentage || 0},
        ${body.deposit_markup_fixed || 0},
        ${body.withdrawal_markup || 0},
        ${body.min_deposit || 1},
        ${body.min_withdrawal || 10},
        ${body.max_withdrawal || 10000},
        ${body.daily_limit || 10000},
        ${body.route_type || 'white'},
        ${body.is_active ?? true},
        ${body.company_id || null},
        ${body.max_ticket || null},
        ${body.badge || null},
        ${body.is_selectable ?? false},
        ${webhookSecret},
        NOW(),
        NOW()
      )
      RETURNING *
    `;

    // Log de auditoria e envio do evento para o Discord.
    await recordAuditLog({
      action: "CREATE_ACQUIRER",
      entityType: "acquirer",
      entityId: id,
      newValue: { name: body.name, code },
    });

    return NextResponse.json({ success: true, acquirer: result[0] });
  } catch (error) {
    console.error("[v0] Error:", error);
    return NextResponse.json({ error: "Erro interno" }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    const body = await request.json();
    const { id, force } = body;

    if (!id) {
      return NextResponse.json({ error: "ID obrigatório" }, { status: 400 });
    }

    // Buscar adquirente antes de deletar para log
    const acquirerResult = await sql`SELECT * FROM acquirers WHERE id = ${id}`;
    const acquirer = acquirerResult[0];

    if (!acquirer) {
      return NextResponse.json({ error: "Adquirente não encontrado" }, { status: 404 });
    }

    // Verificar usuários vinculados (FK profiles.acquirer_id -> acquirers.id)
    const linkedResult = await sql`
      SELECT COUNT(*)::int AS count FROM profiles WHERE acquirer_id = ${id}
    `;
    const linkedProfiles = linkedResult[0]?.count ?? 0;

    if (linkedProfiles > 0 && !force) {
      // Sem force: não deletar, informar o admin quantos usuários dependem dela
      return NextResponse.json(
        {
          error: `Esta adquirente está vinculada a ${linkedProfiles} usuário(s).`,
          linkedProfiles,
          requiresForce: true,
        },
        { status: 409 },
      );
    }

    // Com force (ou sem vínculos): desvincular usuários e então remover
    if (linkedProfiles > 0) {
      await sql`UPDATE profiles SET acquirer_id = NULL WHERE acquirer_id = ${id}`;
    }

    await sql`DELETE FROM acquirers WHERE id = ${id}`;

    // Log de auditoria e envio do evento para o Discord.
    await recordAuditLog({
      action: "DELETE_ACQUIRER",
      entityType: "acquirer",
      entityId: id,
      oldValue: { name: acquirer.name, code: acquirer.code, unlinkedProfiles: linkedProfiles },
    });

    return NextResponse.json({ success: true, unlinkedProfiles: linkedProfiles });
  } catch (error) {
    console.error("[v0] Error:", error);
    return NextResponse.json({ error: "Erro interno ao remover adquirente" }, { status: 500 });
  }
}

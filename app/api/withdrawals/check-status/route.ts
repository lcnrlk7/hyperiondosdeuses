import { NextRequest, NextResponse } from "next/server";
import { sql } from "@/lib/db";
import { verifyAuth } from "@/lib/auth";
import { getAcquirerForUser } from "@/lib/acquirers";
import { MedusaPayments } from "@/lib/acquirers/medusa";
import { MedusaOnline, isMedusaOnline } from "@/lib/acquirers/medusa-online";
import { VortexPay, isVortexPay } from "@/lib/acquirers/vortexpay";

/**
 * Verifica e atualiza o status de um saque consultando a adquirente
 * POST /api/withdrawals/check-status
 * Body: { withdrawal_id: string }
 */
export async function POST(request: NextRequest) {
  try {
    // Extrair token do header Authorization
    const authHeader = request.headers.get("authorization");
    const token = authHeader?.replace("Bearer ", "");
    
    if (!token) {
      return NextResponse.json({ error: "Token não fornecido" }, { status: 401 });
    }
    
    const sessionUser = await verifyAuth(token);
    if (!sessionUser) {
      return NextResponse.json({ error: "Não autorizado" }, { status: 401 });
    }

    const { withdrawal_id } = await request.json();

    if (!withdrawal_id) {
      return NextResponse.json({ error: "ID do saque não informado" }, { status: 400 });
    }

    // Buscar saque do usuário
    const withdrawals = await sql`
      SELECT w.*, p.route_type
      FROM withdrawals w
      JOIN profiles p ON w.user_id = p.id
      WHERE w.id = ${withdrawal_id} AND w.user_id = ${sessionUser.userId}
    `;

    if (withdrawals.length === 0) {
      return NextResponse.json({ error: "Saque não encontrado" }, { status: 404 });
    }

    const withdrawal = withdrawals[0];

    // Se já está em status final, não precisa verificar
    if (withdrawal.status === "completed" || withdrawal.status === "failed" || withdrawal.status === "rejected") {
      return NextResponse.json({
        success: true,
        status: withdrawal.status,
        message: "Saque já está em status final"
      });
    }

    // Se não tem ID da adquirente, não podemos verificar
    if (!withdrawal.acquirer_withdrawal_id) {
      return NextResponse.json({
        success: false,
        status: withdrawal.status,
        message: "Saque não possui ID da adquirente para verificação"
      });
    }

    // Buscar configuração da adquirente
    const acquirer = await getAcquirerForUser(sessionUser.userId);

    if (!acquirer) {
      return NextResponse.json({
        success: false,
        status: withdrawal.status,
        message: "Adquirente não configurada para verificação"
      });
    }

    // Consultar status na adquirente e mapear para o status interno.
    let newStatus = withdrawal.status;
    let acquirerRawStatus = "";

    if (isMedusaOnline(acquirer)) {
      // Liquidante Medusa Online: GET /api/saques/:id (retorna status ja mapeado)
      const client = new MedusaOnline({ apiKey: acquirer.api_key, baseUrl: acquirer.api_url });
      const result = await client.getWithdrawal(withdrawal.acquirer_withdrawal_id);
      if (!result.success) {
        return NextResponse.json({
          success: false,
          status: withdrawal.status,
          message: "Não foi possível consultar status na adquirente"
        });
      }
      acquirerRawStatus = result.status || "";
      if (["completed"].includes(acquirerRawStatus)) newStatus = "completed";
      else if (["failed", "cancelled", "refunded"].includes(acquirerRawStatus)) newStatus = "failed";
      else newStatus = "processing";
    } else if (isVortexPay(acquirer)) {
      // VortexPag: GET /withdrawals/:id (retorna status ja mapeado)
      const client = new VortexPay({ publicKey: acquirer.api_key, secretKey: acquirer.api_secret || "", baseUrl: acquirer.api_url });
      const result = await client.getWithdrawal(withdrawal.acquirer_withdrawal_id);
      if (!result.success) {
        return NextResponse.json({
          success: false,
          status: withdrawal.status,
          message: "Não foi possível consultar status na adquirente"
        });
      }
      acquirerRawStatus = result.status || "";
      if (["completed"].includes(acquirerRawStatus)) newStatus = "completed";
      else if (["failed", "cancelled", "refunded"].includes(acquirerRawStatus)) newStatus = "failed";
      else newStatus = "processing";
    } else if (acquirer.code === "medusa" || acquirer.code === "medusa_white") {
      // Medusa legada: consulta via cliente legado
      const client = new MedusaPayments({
        secretKey: acquirer.api_key,
        licenseKey: acquirer.api_secret
      });
      const medusaStatus = await client.getWithdrawalStatus(withdrawal.acquirer_withdrawal_id);
      if (!medusaStatus) {
        return NextResponse.json({
          success: false,
          status: withdrawal.status,
          message: "Não foi possível consultar status na adquirente"
        });
      }
      acquirerRawStatus = medusaStatus.status.toLowerCase();
      if (["approved", "paid", "completed", "success"].includes(acquirerRawStatus)) {
        newStatus = "completed";
      } else if (["refused", "failed", "cancelled", "error"].includes(acquirerRawStatus)) {
        newStatus = "failed";
      } else if (["pending", "processing", "waiting"].includes(acquirerRawStatus)) {
        newStatus = "processing";
      }
    } else {
      return NextResponse.json({
        success: false,
        status: withdrawal.status,
        message: "Verificação automática não disponível para esta adquirente"
      });
    }

    // Se status mudou, atualizar no banco
    if (newStatus !== withdrawal.status) {
      if (newStatus === "failed") {
        // SEGURANCA: transicao idempotente + estorno atomico. Duas chamadas
        // simultaneas (ou repetidas) nao conseguem estornar o mesmo saque duas
        // vezes: o saldo so volta se ESTE request tirou o saque do status nao-final.
        const refunded = await sql`
          WITH failed AS (
            UPDATE withdrawals
            SET status = 'failed', processed_at = NOW()
            WHERE id = ${withdrawal_id}
              AND status NOT IN ('failed', 'completed', 'rejected')
            RETURNING user_id, amount
          )
          UPDATE profiles p
          SET balance = p.balance + failed.amount, updated_at = NOW()
          FROM failed
          WHERE p.id = failed.user_id
          RETURNING p.id
        `;

        if (refunded.length > 0) {
          // Notificar usuário
          await sql`
            INSERT INTO user_notifications (id, user_id, title, message, type, created_at)
            VALUES (
              ${crypto.randomUUID()},
              ${sessionUser.userId},
              'Saque Falhou',
              ${`Seu saque de R$ ${Number(withdrawal.amount).toFixed(2)} falhou. O valor foi devolvido ao seu saldo.`},
              'error',
              NOW()
            )
          `;
        }
      } else {
        // Transicao idempotente para status nao-final: nao movimenta saldo.
        await sql`
          UPDATE withdrawals 
          SET status = ${newStatus}, processed_at = NOW()
          WHERE id = ${withdrawal_id}
            AND status NOT IN ('failed', 'completed', 'rejected')
        `;

        // Se completou, notificar usuário
        if (newStatus === "completed") {
          await sql`
            INSERT INTO user_notifications (id, user_id, title, message, type, created_at)
            VALUES (
              ${crypto.randomUUID()},
              ${sessionUser.userId},
              'Saque Concluído!',
              ${`Seu saque de R$ ${Number(withdrawal.net_amount).toFixed(2)} foi enviado para a chave PIX ${withdrawal.pix_key}.`},
              'success',
              NOW()
            )
          `;
        }
      }

      return NextResponse.json({
        success: true,
        status: newStatus,
        previous_status: withdrawal.status,
        acquirer_status: acquirerRawStatus,
        message: `Status atualizado de ${withdrawal.status} para ${newStatus}`
      });
    }

    return NextResponse.json({
      success: true,
      status: withdrawal.status,
      acquirer_status: acquirerRawStatus,
      message: "Status não alterado"
    });

  } catch (error) {
    console.error("[Check Withdrawal Status] Erro:", error);
    return NextResponse.json(
      { error: "Erro ao verificar status do saque" },
      { status: 500 }
    );
  }
}

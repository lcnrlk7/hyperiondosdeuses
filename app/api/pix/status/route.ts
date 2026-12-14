import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { sql } from "@/lib/db";
import { MedusaPayments, MEDUSA_STATUS_MAP } from "@/lib/acquirers/medusa";
import { MedusaOnline, isMedusaOnline } from "@/lib/acquirers/medusa-online";
import { VortexPay, isVortexPay } from "@/lib/acquirers/vortexpay";
import { notifyPixPaid } from "@/lib/notifications";
import { confirmPaymentAtomically } from "@/lib/payment-confirmation";

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const transactionId = searchParams.get("transactionId") || searchParams.get("id");
    const apiKey = request.headers.get("x-api-key");

    if (!transactionId) {
      return NextResponse.json(
        { error: "ID da transação é obrigatório" },
        { status: 400 }
      );
    }

    let userId: string | null = null;

    if (apiKey) {
      const result = await sql`SELECT id FROM profiles WHERE api_key = ${apiKey}`;
      if (result.length > 0) {
        userId = result[0].id;
      }
    }

    if (!userId) {
      const sessionUser = await getCurrentUser();
      if (sessionUser) {
        userId = sessionUser.id;
      }
    }

    if (!userId) {
      return NextResponse.json(
        { error: "Não autorizado" },
        { status: 401 }
      );
    }

    const txResult = await sql`
      SELECT * FROM transactions WHERE id = ${transactionId} AND user_id = ${userId}
    `;

    if (txResult.length === 0) {
      return NextResponse.json(
        { error: "Transação não encontrada" },
        { status: 404 }
      );
    }

    const transaction = txResult[0];

    if (transaction.status === "completed" || transaction.status === "paid") {
      return NextResponse.json({
        id: transaction.id,
        transactionId: transaction.id,
        externalId: transaction.external_id,
        status: transaction.status,
        amount: transaction.amount,
        netAmount: transaction.net_amount,
        fee: transaction.fee,
        paidAt: transaction.paid_at,
        expiresAt: transaction.expires_at,
        createdAt: transaction.created_at,
      });
    }

    // Extrair acquirer_id do metadata para saber qual adquirente verificar
    let acquirerId: string | null = null;
    let acquirerCode: string | null = null;
    
    if (transaction.metadata) {
      const metadata = typeof transaction.metadata === 'string' 
        ? JSON.parse(transaction.metadata) 
        : transaction.metadata;
      acquirerId = metadata.acquirer_id || null;
      // Também verificar se o acquirer code foi salvo diretamente
      if (metadata.acquirer_code) {
        acquirerCode = metadata.acquirer_code;
      }
    }

    // Carregar a configuracao COMPLETA da adquirente (nao apenas o code), para
    // detectar corretamente a liquidante Medusa Online mesmo quando o CEO
    // cadastra a conta com um code proprio (ex.: "conta2"). A deteccao passa a
    // considerar a api_url, e nao so o prefixo do code.
    let acquirerRow: { code?: string; api_key?: string; api_url?: string; api_secret?: string } | null = null;
    if (acquirerId) {
      const r = await sql`SELECT code, api_key, api_url, api_secret FROM acquirers WHERE id = ${acquirerId} LIMIT 1`;
      if (r.length > 0) acquirerRow = r[0] as typeof acquirerRow;
    }
    if (!acquirerRow && acquirerCode) {
      const r = await sql`SELECT code, api_key, api_url, api_secret FROM acquirers WHERE code = ${acquirerCode} LIMIT 1`;
      if (r.length > 0) acquirerRow = r[0] as typeof acquirerRow;
    }
    // Fallback: se ID numerico e provavelmente Medusa legada
    if (!acquirerRow && transaction.acquirer_transaction_id && /^\d+$/.test(String(transaction.acquirer_transaction_id))) {
      const r = await sql`SELECT code, api_key, api_url, api_secret FROM acquirers WHERE code = 'medusa' AND is_active = true LIMIT 1`;
      if (r.length > 0) acquirerRow = r[0] as typeof acquirerRow;
    }
    // Ultimo fallback: adquirente ativa padrao
    if (!acquirerRow) {
      const r = await sql`SELECT code, api_key, api_url, api_secret FROM acquirers WHERE is_active = true ORDER BY created_at DESC LIMIT 1`;
      if (r.length > 0) acquirerRow = r[0] as typeof acquirerRow;
    }
    acquirerCode = acquirerRow?.code || acquirerCode;

    if ((transaction.acquirer_transaction_id || transaction.external_id) && acquirerRow) {
      try {
        let newStatus = transaction.status;
        let paidAt: string | null = null;

        // Verificar com a liquidante Medusa Online (detecta por api_url, nao so pelo code)
        if (isMedusaOnline(acquirerRow)) {
          const client = new MedusaOnline({
            apiKey: acquirerRow.api_key as string,
            baseUrl: acquirerRow.api_url,
          });
          const checkResult = await client.getPix(
            transaction.acquirer_transaction_id || transaction.external_id
          );
          // getPix ja devolve status interno (pending/completed/failed/refunded)
          if (checkResult.success && checkResult.status) {
            newStatus = checkResult.status;
            if (newStatus === "completed") {
              paidAt = new Date().toISOString();
            }
          }
        }
        // Verificar com a adquirente VortexPag (detecta por api_url ou code)
        else if (isVortexPay(acquirerRow)) {
          const client = new VortexPay({
            publicKey: acquirerRow.api_key as string,
            secretKey: (acquirerRow.api_secret as string) || "",
            baseUrl: acquirerRow.api_url,
          });
          const checkResult = await client.getPix(
            transaction.acquirer_transaction_id || transaction.external_id
          );
          if (checkResult.success && checkResult.status) {
            newStatus = checkResult.status;
            if (newStatus === "completed") {
              paidAt = new Date().toISOString();
            }
          }
        }
        // Verificar com Medusa (legado)
        else if (acquirerCode === 'medusa' || acquirerCode === 'medusa_white') {
          const acquirerResult = await sql`
            SELECT api_key, api_secret FROM acquirers WHERE code = 'medusa' AND is_active = true LIMIT 1
          `;
          
          if (acquirerResult.length > 0) {
            const medusa = new MedusaPayments({
              secretKey: acquirerResult[0].api_key,
              licenseKey: acquirerResult[0].api_secret,
            });

            const checkResult = await medusa.getTransaction(
              transaction.acquirer_transaction_id || transaction.external_id
            );

            if (checkResult) {
              const medusaStatus = checkResult.status || (checkResult.transaction as { status?: string })?.status;
              if (medusaStatus) {
                newStatus = MEDUSA_STATUS_MAP[medusaStatus] || transaction.status;
                if (checkResult.paidAt || (checkResult.transaction as { paidAt?: string })?.paidAt) {
                  paidAt = checkResult.paidAt || (checkResult.transaction as { paidAt?: string })?.paidAt || null;
                }
              }
            }
          }
        }

        // Se o status mudou, atualizar
        if (newStatus !== transaction.status) {
          paidAt = paidAt || (newStatus === "completed" ? new Date().toISOString() : null);

          if (newStatus === "completed") {
            const confirmation = await confirmPaymentAtomically(
              transactionId,
              `pix_status:${acquirerCode || "unknown"}`,
              paidAt,
            );

            if (confirmation.credited) {
              try {
                await notifyPixPaid(
                  userId,
                  confirmation.grossAmount || 0,
                  confirmation.netAmount || 0,
                  transaction.payer_name || undefined,
                  transactionId,
                );
              } catch (notifError) {
                console.error("Error creating notification:", notifError);
              }
            }
          } else {
            await sql`
              UPDATE transactions SET status = ${newStatus}, paid_at = ${paidAt}, updated_at = NOW()
              WHERE id = ${transactionId} AND status IN ('pending', 'processing')
            `;
          }

          return NextResponse.json({
            id: transaction.id,
            transactionId: transaction.id,
            externalId: transaction.external_id,
            status: newStatus,
            amount: transaction.amount,
            netAmount: transaction.net_amount,
            fee: transaction.fee,
            paidAt,
            expiresAt: transaction.expires_at,
            createdAt: transaction.created_at,
          });
        }
      } catch (err) {
        console.error("Error checking payment status:", err);
      }
    }

    return NextResponse.json({
      id: transaction.id,
      transactionId: transaction.id,
      externalId: transaction.external_id,
      status: transaction.status,
      amount: transaction.amount,
      netAmount: transaction.net_amount,
      fee: transaction.fee,
      paidAt: transaction.paid_at,
      expiresAt: transaction.expires_at,
      createdAt: transaction.created_at,
    });
  } catch (error) {
    console.error("Error getting PIX status:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Erro ao consultar status" },
      { status: 500 }
    );
  }
}

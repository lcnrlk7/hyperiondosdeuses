import { NextResponse } from "next/server";
import { sql } from "@/lib/db";
import { notifyPixPaid } from "@/lib/notifications";
import { confirmPaymentAtomically } from "@/lib/payment-confirmation";
import { isCronAuthorized } from "@/lib/cron-auth";
import { MedusaOnline } from "@/lib/acquirers/medusa-online";

// Mapeamento de status da Medusa para status interno
const MEDUSA_STATUS_MAP: Record<string, string> = {
  // Status de sucesso -> completed
  approved: "completed",
  paid: "completed",
  
  // Status de falha -> failed
  refused: "failed",
  cancelled: "failed",
  chargeback: "failed",
  
  // Status pendentes -> mantém pending
  waiting_payment: "pending",
  pending: "pending",
  processing: "pending",
  in_protest: "pending",
  refunded: "refunded",
};

interface MedusaTransaction {
  id: number;
  status: string;
  amount?: number;
  createdAt?: string;
  created_at?: string;
}

interface MedusaListResponse {
  vendas?: MedusaTransaction[];
  transactions?: MedusaTransaction[];
  data?: MedusaTransaction[];
  total?: number;
  page?: number;
  pageSize?: number;
  [key: string]: unknown;
}

export async function GET(request: Request) {
  const dbSql = sql;
  
  try {
    if (!isCronAuthorized(request)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    console.log("[Sync Transactions] Iniciando sincronização...");

    // ============================================================
    // Sweep da liquidante Medusa Online (IDs UUID).
    // O bloco Medusa legado abaixo so trata IDs numericos, entao as
    // transacoes Medusa Online eram ignoradas pelo cron. Aqui consultamos
    // cada pendente pela config da propria adquirente e creditamos de forma
    // atomica (mesma barreira de idempotencia do webhook/polling).
    // ============================================================
    let onlineSynced = 0;
    try {
      const onlinePending = await sql`
        SELECT t.id, t.user_id, t.payer_name, t.acquirer_transaction_id, t.external_id,
               a.api_key, a.api_url
        FROM transactions t
        JOIN acquirers a ON a.id = NULLIF(t.metadata->>'acquirer_id', '')::uuid
        WHERE t.status IN ('pending', 'processing')
          AND t.type = 'pix_in'
          AND t.created_at > NOW() - INTERVAL '24 hours'
          AND (a.code LIKE 'medusa_online%' OR a.api_url LIKE '%medusapayments.online%')
        ORDER BY t.created_at DESC
        LIMIT 100
      `;

      for (const tx of onlinePending) {
        const vendaId = tx.acquirer_transaction_id || tx.external_id;
        if (!vendaId) continue;
        try {
          const client = new MedusaOnline({ apiKey: tx.api_key, baseUrl: tx.api_url });
          const check = await client.getPix(String(vendaId));
          if (check.success && check.status === "completed" && !check.simulated) {
            const confirmation = await confirmPaymentAtomically(tx.id, "cron_sync_medusa_online");
            if (confirmation.credited) {
              onlineSynced++;
              try {
                await notifyPixPaid(
                  tx.user_id,
                  confirmation.grossAmount || 0,
                  confirmation.netAmount || 0,
                  tx.payer_name || undefined,
                  tx.id,
                );
              } catch {}
            }
          } else if (check.success && (check.status === "failed" || check.status === "refunded")) {
            await sql`
              UPDATE transactions SET status = ${check.status}, updated_at = NOW()
              WHERE id = ${tx.id} AND status IN ('pending', 'processing')
            `;
          }
        } catch (e) {
          console.error(`[Sync Transactions] Erro Medusa Online tx ${tx.id}:`, e);
        }
      }
      if (onlinePending.length > 0) {
        console.log(`[Sync Transactions] Medusa Online: ${onlineSynced}/${onlinePending.length} confirmadas`);
      }
    } catch (e) {
      console.error("[Sync Transactions] Erro no sweep Medusa Online:", e);
    }

    // Buscar transações pendentes que têm acquirer_transaction_id da Medusa (numérico)
    const pendingTransactions = await sql`
      SELECT t.id, t.user_id, t.amount, t.fee, t.net_amount, t.acquirer_transaction_id, t.status,
             p.balance as user_balance
      FROM transactions t
      LEFT JOIN profiles p ON t.user_id = p.id
      WHERE t.status = 'pending' 
        AND t.acquirer_transaction_id IS NOT NULL
        AND t.acquirer_transaction_id ~ '^[0-9]+$'
        AND t.created_at > NOW() - INTERVAL '24 hours'
      ORDER BY t.created_at DESC
      LIMIT 100
    `;

    if (pendingTransactions.length === 0) {
      console.log("[Sync Transactions] Nenhuma transação Medusa legada pendente");
      return NextResponse.json({ success: true, message: "Nenhuma transação Medusa legada pendente", synced: onlineSynced });
    }

    console.log(`[Sync Transactions] ${pendingTransactions.length} transações pendentes`);

    // Buscar configuração da Medusa
    const acquirers = await sql`
      SELECT api_key, api_secret FROM acquirers WHERE code = 'medusa' AND is_active = true
    `;

    if (acquirers.length === 0) {
      // Medusa legada pode nao existir (operacao so com Medusa Online) — o sweep acima ja rodou.
      return NextResponse.json({ success: true, message: "Medusa legada não configurada", synced: onlineSynced });
    }

    const secretKey = acquirers[0].api_key;
    
    // Listar transações da Medusa usando o endpoint /v1/all/transactions
    const authString = Buffer.from(`x:${secretKey}`).toString("base64");
    
    const response = await fetch(
      `https://api.medusapayments.com/v1/all/transactions?page=1&pageSize=50`,
      {
        method: "GET",
        headers: {
          "Authorization": `Basic ${authString}`,
          "Content-Type": "application/json",
        },
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      console.error("[Sync Transactions] Erro ao listar transações Medusa:", response.status, errorText);
      return NextResponse.json({ error: "Erro ao consultar Medusa" }, { status: 500 });
    }

    const medusaData: MedusaListResponse = await response.json();
    console.log("[Sync Transactions] Resposta Medusa:", JSON.stringify(medusaData).substring(0, 500));
    
    // A resposta vem como { vendas: [...] } conforme documentação da Medusa
    const medusaTransactions: MedusaTransaction[] = 
      medusaData.vendas || 
      medusaData.transactions || 
      medusaData.data || 
      (Array.isArray(medusaData) ? medusaData : []);

    if (!Array.isArray(medusaTransactions) || medusaTransactions.length === 0) {
      console.log("[Sync Transactions] Nenhuma transação retornada da Medusa");
      return NextResponse.json({ success: true, message: "Nenhuma transação na Medusa", synced: onlineSynced });
    }

    console.log(`[Sync Transactions] ${medusaTransactions.length} transações da Medusa`);

    // Criar mapa de transações Medusa por valor (em centavos)
    // Como os IDs podem ser diferentes, fazemos matching por valor + proximidade de tempo
    const medusaByAmount = new Map<number, MedusaTransaction[]>();
    for (const tx of medusaTransactions) {
      const amount = tx.amount || 0;
      if (!medusaByAmount.has(amount)) {
        medusaByAmount.set(amount, []);
      }
      medusaByAmount.get(amount)!.push(tx);
    }

    let syncedCount = 0;
    const results: Array<{ id: string; medusaId: string; oldStatus: string; newStatus: string }> = [];

    for (const transaction of pendingTransactions) {
      // Converter nosso valor para centavos (Medusa usa centavos)
      const ourAmountCents = Math.round(Number(transaction.amount) * 100);
      const candidates = medusaByAmount.get(ourAmountCents) || [];
      
      if (candidates.length === 0) {
        continue;
      }

      // Encontrar a transação Medusa com data mais próxima
      const ourDate = new Date(transaction.created_at).getTime();
      let bestMatch: MedusaTransaction | null = null;
      let bestTimeDiff = Infinity;

      for (const medusaTx of candidates) {
        // Só considerar se status mudou (paid, approved, cancelled, etc)
        const status = (medusaTx.status || "").toLowerCase();
        if (status === "waiting_payment" || status === "pending") {
          continue;
        }

        const medusaDate = new Date(medusaTx.createdAt || medusaTx.created_at || "").getTime();
        const timeDiff = Math.abs(ourDate - medusaDate);
        
        // Aceitar se a diferença for menor que 5 minutos
        if (timeDiff < 5 * 60 * 1000 && timeDiff < bestTimeDiff) {
          bestTimeDiff = timeDiff;
          bestMatch = medusaTx;
        }
      }

      if (!bestMatch) {
        continue;
      }

      const medusaTx = bestMatch;

      const medusaStatus = (medusaTx.status || "").toLowerCase();
      const internalStatus = MEDUSA_STATUS_MAP[medusaStatus] || "pending";

      console.log(`[Sync Transactions] Match encontrado! Nosso ID: ${transaction.id}, Valor: R$ ${transaction.amount}, Medusa ID: ${medusaTx.id}, Status Medusa: ${medusaStatus}, Status interno: ${internalStatus}`);

      // Se o status mudou para algo diferente de pending, atualizar
      if (internalStatus !== "pending" && internalStatus !== transaction.status) {
        try {
          if (internalStatus === "completed") {
            const confirmation = await confirmPaymentAtomically(transaction.id, "cron_sync_transactions");

            if (confirmation.credited) {
              await notifyPixPaid(
                transaction.user_id,
                confirmation.grossAmount || 0,
                confirmation.netAmount || 0,
                transaction.payer_name || undefined,
                transaction.id,
              );
              console.log(`[Sync Transactions] Pagamento ${transaction.id} creditado com sucesso`);
            }
          } else if (internalStatus === "failed" || internalStatus === "refunded") {
            await sql`
              UPDATE transactions SET status = ${internalStatus} WHERE id = ${transaction.id}
            `;

            await sql`
              INSERT INTO user_notifications (id, user_id, title, message, type, created_at)
              VALUES (
                ${crypto.randomUUID()},
                ${transaction.user_id},
                'Pagamento não confirmado',
                ${`Seu depósito de R$ ${Number(transaction.amount).toFixed(2)} não foi confirmado.`},
                'error',
                NOW()
              )
            `;
          }

          results.push({
            id: transaction.id,
            medusaId: transaction.acquirer_transaction_id,
            oldStatus: transaction.status,
            newStatus: internalStatus,
          });
          syncedCount++;
        } catch (updateError) {
          console.error(`[Sync Transactions] Erro ao atualizar ${transaction.id}:`, updateError);
        }
      }
    }

    console.log(`[Sync Transactions] Concluído. ${syncedCount} transações sincronizadas.`);

    return NextResponse.json({
      success: true,
      checked: pendingTransactions.length,
      synced: syncedCount + onlineSynced,
      medusaLegacySynced: syncedCount,
      medusaOnlineSynced: onlineSynced,
      results,
    });
  } catch (error) {
    console.error("[Sync Transactions] Erro:", error);
    return NextResponse.json({ error: "Erro interno" }, { status: 500 });
  }
}

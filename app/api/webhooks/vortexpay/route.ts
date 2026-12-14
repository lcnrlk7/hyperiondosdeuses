import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { sql } from "@/lib/db";
import {
  notifyPixPaid,
  notifyWithdrawalCompleted,
  notifyWithdrawalFailed,
} from "@/lib/notifications";
import { logTransactionStatusUpdate, logWithdrawalStatusUpdate } from "@/lib/discord-webhook";
import { sendMerchantWebhook } from "@/lib/merchant-webhook";
import { VortexPay } from "@/lib/acquirers/vortexpay";
import { confirmPaymentAtomically } from "@/lib/payment-confirmation";

/**
 * Webhook receptor da adquirente VortexPag (api.vortexpag.com)
 *
 * Eventos (doc oficial):
 *  - payment.approved     -> cobranca PIX confirmada (credita saldo)
 *  - withdrawal.settled   -> saque liquidado com sucesso
 *  - withdrawal.refused   -> saque recusado (nenhum valor debitado, apenas finaliza)
 *  - withdrawal.returned  -> saque devolvido pelo banco destinatario (estorna ao saldo)
 *  - med.opened/med.chargeback/med.closed -> contestacoes PIX (apenas registradas/alertadas)
 *
 * Headers de cada entrega:
 *  - x-vortexpay-event:    nome do evento
 *  - x-vortexpay-delivery: id unico da entrega (idempotencia)
 *
 * SEGURANCA: antes de creditar um pagamento aprovado, reconfirmamos com a
 * propria VortexPag (GET /payments/pix/:id) para que um webhook forjado
 * jamais credite saldo sem o aval da adquirente.
 */
export async function POST(request: NextRequest) {
  try {
    const rawBody = await request.text();
    const eventName = request.headers.get("x-vortexpay-event") || "";
    const deliveryId = request.headers.get("x-vortexpay-delivery") || "";

    let payload: any;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Payload inválido" }, { status: 400 });
    }

    const event: string = eventName || payload.event || "";
    const data = payload.data || {};
    const deliveryIdResolved = deliveryId || payload.id || "";

    console.log(`[VortexPag Webhook] evento=${event} delivery=${deliveryIdResolved}`);

    if (!event) {
      return NextResponse.json({ success: true, message: "Sem evento no payload" });
    }

    // Idempotencia: o mesmo evento pode ser entregue mais de uma vez.
    if (deliveryIdResolved) {
      const duplicate = await sql`
        SELECT id FROM webhook_logs
        WHERE url = 'vortexpay'
          AND success = true
          AND payload->>'deliveryId' = ${deliveryIdResolved}
        LIMIT 1
      `;
      if (duplicate.length > 0) {
        return NextResponse.json({ success: true, message: "Evento já processado" });
      }
    }

    let result: NextResponse;
    switch (event) {
      case "payment.approved":
        result = await handlePaymentApproved(data);
        break;
      case "withdrawal.settled":
        result = await handleWithdrawalSettled(data);
        break;
      case "withdrawal.refused":
        result = await handleWithdrawalRefused(data);
        break;
      case "withdrawal.returned":
        result = await handleWithdrawalReturned(data);
        break;
      case "med.opened":
      case "med.chargeback":
      case "med.closed":
        result = await handleMedEvent(event, data);
        break;
      default:
        result = NextResponse.json({ success: true, message: `Evento ${event} sem ação` });
    }

    try {
      await sql`
        INSERT INTO webhook_logs (id, url, payload, response_status, success, created_at)
        VALUES (${crypto.randomUUID()}, 'vortexpay', ${JSON.stringify({
          deliveryId: deliveryIdResolved || null,
          event,
          data,
        })}, 200, true, NOW())
      `;
    } catch {}

    return result;
  } catch (error) {
    console.error("[VortexPag Webhook] Erro:", error);
    return NextResponse.json({ error: "Erro ao processar webhook" }, { status: 500 });
  }
}

async function getVortexPayClientForTransaction(acquirerId: string | undefined): Promise<VortexPay | null> {
  const rows = acquirerId
    ? await sql`SELECT api_key, api_secret, api_url FROM acquirers WHERE id = ${acquirerId} LIMIT 1`
    : await sql`SELECT api_key, api_secret, api_url FROM acquirers WHERE api_url ILIKE '%vortexpag.com%' AND is_active = true LIMIT 1`;
  if (rows.length === 0) return null;
  return new VortexPay({ publicKey: rows[0].api_key, secretKey: rows[0].api_secret || "", baseUrl: rows[0].api_url });
}

/**
 * payment.approved -> credita o deposito PIX, reconfirmando com a adquirente.
 */
async function handlePaymentApproved(data: Record<string, any>): Promise<NextResponse> {
  const paymentId: string | undefined = data.payment_id;
  if (!paymentId) {
    return NextResponse.json({ success: true, message: "Sem payment_id no payload" });
  }

  const transactions = await sql`
    SELECT t.id, t.user_id, t.amount, t.fee, t.net_amount, t.status, t.external_id, t.payer_name,
           (t.metadata->>'acquirer_id') AS acquirer_id,
           p.email AS profile_email, p.name AS profile_name, p.webhook_url, p.webhook_secret, p.referred_by
    FROM transactions t
    LEFT JOIN profiles p ON t.user_id = p.id
    WHERE t.acquirer_transaction_id = ${String(paymentId)}
       OR t.external_id = ${String(paymentId)}
    ORDER BY t.created_at DESC
    LIMIT 1
  `;

  if (transactions.length === 0) {
    console.log(`[VortexPag Webhook] Transação do pagamento ${paymentId} não encontrada`);
    return NextResponse.json({ success: true, message: "Transação não encontrada" });
  }

  const transaction = transactions[0];

  if (transaction.status === "completed") {
    return NextResponse.json({ success: true, message: "Transação já creditada" });
  }

  // Reconfirmacao server-to-server: o credito SO ocorre se a propria VortexPag
  // confirmar que o pagamento foi aprovado.
  const client = await getVortexPayClientForTransaction(transaction.acquirer_id);
  if (!client) {
    console.warn(`[VortexPag Webhook] Nenhuma credencial encontrada para reconfirmar o pagamento ${paymentId}`);
    return NextResponse.json({ success: true, message: "Adquirente não configurada" });
  }

  const confirmed = await client.getPix(String(paymentId));
  if (!confirmed.success || confirmed.status !== "completed") {
    console.warn(`[VortexPag Webhook] Pagamento ${paymentId} não confirmado pela adquirente`);
    return NextResponse.json({ success: true, message: "Pagamento não confirmado pela adquirente" });
  }

  const expectedAmount = Number(transaction.amount);
  const confirmedAmount = Number(data.amount_cents ?? 0) / 100 || confirmed.amount;
  if (Number.isFinite(confirmedAmount) && Math.abs(Number(confirmedAmount) - expectedAmount) > 0.009) {
    console.warn(`[VortexPag Webhook] Valor divergente para pagamento ${paymentId}`);
    return NextResponse.json({ error: "Valor divergente" }, { status: 400 });
  }

  const confirmation = await confirmPaymentAtomically(
    transaction.id as string,
    "vortexpay_webhook",
    data.approved_at || null,
  );
  if (!confirmation.credited) {
    return NextResponse.json({ success: true, message: "Transação já creditada" });
  }

  const grossAmount = confirmation.grossAmount || 0;
  const netAmount = confirmation.netAmount || 0;

  await notifyPixPaid(
    transaction.user_id as string,
    grossAmount,
    netAmount,
    (data.customer?.name as string) || (transaction.payer_name as string) || undefined,
    transaction.id as string,
  );

  logTransactionStatusUpdate({
    transactionId: transaction.id as string,
    userName: (transaction.profile_name as string) || "N/A",
    userEmail: (transaction.profile_email as string) || "",
    amount: grossAmount,
    oldStatus: "pending",
    newStatus: "completed",
  });

  // Comissao de afiliado (mesmo padrao usado pelos demais webhooks)
  try {
    if (transaction.referred_by) {
      await sql`
        INSERT INTO affiliate_commissions (id, affiliate_id, referred_user_id, transaction_id, amount, status, created_at)
        VALUES (${crypto.randomUUID()}, ${transaction.referred_by}, ${transaction.user_id}, ${transaction.id}, ${0.05}, 'pending', NOW())
      `;
    }
  } catch (e) {
    console.error("[VortexPag Webhook] Erro comissão de afiliado:", e);
  }

  // Webhook do lojista (se configurado)
  if (transaction.webhook_url) {
    try {
      const webhookResult = await sendMerchantWebhook({
        url: transaction.webhook_url as string,
        secret: transaction.webhook_secret as string,
        event: "charge.paid",
        data: {
          transaction_id: transaction.id,
          external_id: transaction.external_id ?? null,
          amount: grossAmount,
          net_amount: netAmount,
          status: "completed",
          payer_name: transaction.payer_name ?? null,
          paid_at: new Date().toISOString(),
        },
      });
      await sql`
        INSERT INTO webhook_logs (id, user_id, transaction_id, url, payload, response_status, success, created_at)
        VALUES (${crypto.randomUUID()}, ${transaction.user_id}, ${transaction.id}, ${transaction.webhook_url}, ${JSON.stringify(webhookResult.payload)}, ${webhookResult.status}, ${webhookResult.ok}, NOW())
      `;
    } catch (e) {
      console.error("[VortexPag Webhook] Erro webhook do lojista:", e);
    }
  }

  console.log(`[VortexPag Webhook] Pagamento ${transaction.id} confirmado e creditado`);
  return NextResponse.json({ success: true });
}

/**
 * withdrawal.settled -> saque liquidado com sucesso pelo banco.
 */
async function handleWithdrawalSettled(data: Record<string, any>): Promise<NextResponse> {
  const withdrawalId: string | undefined = data.withdrawal_id;
  if (!withdrawalId) {
    return NextResponse.json({ success: true, message: "Sem withdrawal_id no payload" });
  }

  const withdrawal = await findWithdrawalByAcquirerId(withdrawalId);
  if (!withdrawal) {
    return NextResponse.json({ success: true, message: "Saque não encontrado" });
  }

  if (withdrawal.status === "completed" || withdrawal.status === "failed" || withdrawal.status === "rejected") {
    return NextResponse.json({ success: true, message: "Saque já em status final" });
  }

  const grossAmount = Number(withdrawal.amount) || 0;
  const fee = Number(withdrawal.fee) || 0;
  const netAmount = Number(withdrawal.net_amount) || (grossAmount - fee);

  await sql`
    UPDATE withdrawals
    SET status = 'completed', processed_at = NOW()
    WHERE id = ${withdrawal.id} AND status NOT IN ('completed', 'failed', 'rejected')
  `;

  await notifyWithdrawalCompleted(
    withdrawal.user_id as string,
    grossAmount,
    netAmount,
    fee,
    withdrawal.pix_key as string,
    data.end_to_end_id || undefined,
  );

  logWithdrawalStatusUpdate({
    withdrawalId: withdrawal.id as string,
    userName: (withdrawal.profile_name as string) || "N/A",
    userEmail: (withdrawal.profile_email as string) || "",
    amount: grossAmount,
    netAmount,
    oldStatus: withdrawal.status as string,
    newStatus: "completed",
    pixKey: withdrawal.pix_key as string,
  });

  console.log(`[VortexPag Webhook] Saque ${withdrawal.id} LIQUIDADO`);
  return NextResponse.json({ success: true, type: "withdrawal", withdrawal_id: withdrawal.id, status: "completed" });
}

/**
 * withdrawal.refused -> saque recusado pelo banco. Nenhum valor foi debitado
 * (a VortexPag nao chega a sacar), entao devolvemos o valor reservado ao saldo.
 */
async function handleWithdrawalRefused(data: Record<string, any>): Promise<NextResponse> {
  const withdrawalId: string | undefined = data.withdrawal_id;
  if (!withdrawalId) {
    return NextResponse.json({ success: true, message: "Sem withdrawal_id no payload" });
  }

  const withdrawal = await findWithdrawalByAcquirerId(withdrawalId);
  if (!withdrawal) {
    return NextResponse.json({ success: true, message: "Saque não encontrado" });
  }

  if (withdrawal.status === "completed" || withdrawal.status === "failed" || withdrawal.status === "rejected") {
    return NextResponse.json({ success: true, message: "Saque já em status final" });
  }

  const grossAmount = Number(withdrawal.amount) || 0;

  // Transicao idempotente + estorno atomico: o saldo so volta se ESTE request
  // tirou o saque do status nao-final (protege contra reprocessamento).
  const refunded = await sql`
    WITH failed AS (
      UPDATE withdrawals
      SET status = 'failed', processed_at = NOW()
      WHERE id = ${withdrawal.id}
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
    await notifyWithdrawalFailed(withdrawal.user_id as string, grossAmount, data.refusal_reason || "Recusado pelo banco");
  }

  console.log(`[VortexPag Webhook] Saque ${withdrawal.id} RECUSADO. Motivo: ${data.refusal_reason || "N/A"}`);
  return NextResponse.json({ success: true, type: "withdrawal", withdrawal_id: withdrawal.id, status: "failed" });
}

/**
 * withdrawal.returned -> saque ja liquidado foi devolvido pelo banco destinatario.
 * Pode ser total ou parcial; cada ocorrencia tem um delivery id proprio, entao
 * multiplos eventos para o mesmo saque sao esperados e cada um credita seu
 * proprio valor (idempotencia garantida pelo deliveryId no nivel do POST).
 */
async function handleWithdrawalReturned(data: Record<string, any>): Promise<NextResponse> {
  const withdrawalId: string | undefined = data.withdrawal_id;
  if (!withdrawalId) {
    return NextResponse.json({ success: true, message: "Sem withdrawal_id no payload" });
  }

  const withdrawal = await findWithdrawalByAcquirerId(withdrawalId);
  if (!withdrawal) {
    return NextResponse.json({ success: true, message: "Saque não encontrado" });
  }

  const returnedAmount = Number(data.amount_cents || 0) / 100;
  if (!Number.isFinite(returnedAmount) || returnedAmount <= 0) {
    return NextResponse.json({ success: true, message: "Valor de devolução inválido" });
  }

  await sql`
    UPDATE profiles SET balance = balance + ${returnedAmount}, updated_at = NOW()
    WHERE id = ${withdrawal.user_id}
  `;

  // Devolucao total marca o saque como devolvido; devolucao parcial mantem o
  // status atual ja que o saque segue liquidado para o restante do valor.
  if (!data.is_partial) {
    await sql`
      UPDATE withdrawals SET status = 'returned', processed_at = NOW()
      WHERE id = ${withdrawal.id} AND status NOT IN ('failed', 'rejected')
    `;
  }

  await notifyWithdrawalFailed(
    withdrawal.user_id as string,
    returnedAmount,
    data.is_partial ? "Devolução parcial pelo banco destinatário" : "Devolução pelo banco destinatário",
  );

  console.log(`[VortexPag Webhook] Saque ${withdrawal.id} DEVOLVIDO (parcial=${Boolean(data.is_partial)}): R$ ${returnedAmount.toFixed(2)}`);
  return NextResponse.json({ success: true, type: "withdrawal", withdrawal_id: withdrawal.id, status: "returned" });
}

/**
 * med.opened / med.chargeback / med.closed -> contestacoes PIX (MED).
 * Nao ha tabela dedicada de infracoes no sistema; registramos o evento nos
 * logs de auditoria e alertamos via Discord para analise manual do time.
 * Em med.chargeback o valor e efetivamente debitado do saldo pela VortexPag,
 * entao replicamos o debito aqui para manter o saldo interno consistente.
 */
async function handleMedEvent(event: string, data: Record<string, any>): Promise<NextResponse> {
  const paymentId: string | undefined = data.payment_id;
  const amount = Number(data.amount_cents || 0) / 100;

  let userId: string | null = null;
  if (paymentId) {
    const rows = await sql`
      SELECT user_id FROM transactions
      WHERE acquirer_transaction_id = ${String(paymentId)} OR external_id = ${String(paymentId)}
      LIMIT 1
    `;
    userId = rows[0]?.user_id || null;
  }

  console.warn(`[VortexPag Webhook] MED ${event}: infraction=${data.infraction_id} payment=${paymentId} valor=R$ ${amount.toFixed(2)}`);

  if (event === "med.chargeback" && userId && amount > 0) {
    await sql`
      UPDATE profiles SET balance = balance - ${amount}, updated_at = NOW()
      WHERE id = ${userId}
    `;
    try {
      await sql`
        INSERT INTO user_notifications (id, user_id, title, message, type, created_at)
        VALUES (
          ${crypto.randomUUID()},
          ${userId},
          'Contestação PIX Aceita',
          ${`Uma contestação PIX no valor de R$ ${amount.toFixed(2)} foi aceita e debitada do seu saldo.`},
          'warning',
          NOW()
        )
      `;
    } catch {}
  }

  try {
    await sql`
      INSERT INTO audit_logs (id, action, entity_type, entity_id, user_id, new_value, created_at)
      VALUES (
        ${crypto.randomUUID()},
        ${`MED_${event.split(".")[1]?.toUpperCase() || "EVENT"}`},
        'transaction',
        ${paymentId || data.infraction_id || null},
        ${userId},
        ${JSON.stringify(data)},
        NOW()
      )
    `;
  } catch (e) {
    console.error("[VortexPag Webhook] Erro ao registrar auditoria de MED:", e);
  }

  return NextResponse.json({ success: true, type: "med", event });
}

async function findWithdrawalByAcquirerId(acquirerWithdrawalId: string): Promise<Record<string, unknown> | null> {
  const rows = await sql`
    SELECT w.id, w.user_id, w.amount, w.fee, w.net_amount, w.status, w.pix_key,
           p.email AS profile_email, p.name AS profile_name
    FROM withdrawals w
    LEFT JOIN profiles p ON w.user_id = p.id
    WHERE w.acquirer_withdrawal_id = ${String(acquirerWithdrawalId)}
    ORDER BY w.created_at DESC
    LIMIT 1
  `;
  return rows.length > 0 ? rows[0] : null;
}

export async function GET() {
  return NextResponse.json({
    status: "ok",
    service: "VortexPag Webhook",
    timestamp: new Date().toISOString(),
  });
}

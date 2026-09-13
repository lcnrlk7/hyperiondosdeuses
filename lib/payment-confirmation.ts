import { sql } from '@/lib/db'
import { buildAuditLogCte } from '@/lib/audit-logger'
import { sendAuditLogToDiscord } from '@/lib/discord-webhook'

export interface PaymentConfirmationResult {
  credited: boolean
  transactionId: string
  userId?: string
  grossAmount?: number
  netAmount?: number
  newBalance?: number
  previousStatus?: string
}

/**
 * Atomically transitions a payment and credits its owner exactly once.
 *
 * The conditional UPDATE is the idempotency gate. Status transition, balance
 * credit and audit record execute as one PostgreSQL statement, so concurrent
 * webhook, polling and cron requests cannot credit the same transaction twice.
 */
export async function confirmPaymentAtomically(
  transactionId: string,
  source: string,
  paidAt?: string | null,
): Promise<PaymentConfirmationResult> {
  const auditId = crypto.randomUUID()
  const auditCte = buildAuditLogCte({
    parameterOffset: 2,
    auditId,
    action: 'PAYMENT_CONFIRMED',
    entityType: 'transaction',
    userIdExpression: 't.user_id',
    entityIdExpression: 't.id',
    newValueExpression: (parameter) => `jsonb_build_object(
      'amount', t.amount,
      'net_amount', ROUND(COALESCE(t.net_amount, t.amount - COALESCE(t.fee, 0))::numeric, 2),
      'new_balance', c.new_balance,
      'source', ${parameter(3)}
    )`,
    fromClause: 'FROM transitioned t JOIN credited c ON c.user_id = t.user_id',
    parameterValues: [source],
  })
  const rows = (await sql.query(
    `WITH transitioned AS (
      UPDATE transactions
      SET status = 'completed',
          paid_at = COALESCE(paid_at, $2::timestamptz, NOW()),
          updated_at = NOW()
      WHERE id = $1
        AND status IN ('pending', 'processing')
      RETURNING id, user_id, amount, fee, net_amount, status
    ), credited AS (
      UPDATE profiles p
      SET balance = p.balance + ROUND(COALESCE(t.net_amount, t.amount - COALESCE(t.fee, 0))::numeric, 2),
          updated_at = NOW()
      FROM transitioned t
      WHERE p.id = t.user_id
      RETURNING p.id AS user_id, p.balance AS new_balance
    ), ${auditCte.text}
    SELECT t.id, t.user_id, t.amount,
           ROUND(COALESCE(t.net_amount, t.amount - COALESCE(t.fee, 0))::numeric, 2) AS net_amount,
           c.new_balance
    FROM transitioned t
    JOIN credited c ON c.user_id = t.user_id
    JOIN audited a ON a.entity_id = t.id`,
    [transactionId, paidAt || null, ...auditCte.values],
  )) as Array<Record<string, unknown>>

  if (rows.length > 0) {
    sendAuditLogToDiscord({
      logId: auditId,
      action: 'PAYMENT_CONFIRMED',
      entityType: 'transaction',
      entityId: String(rows[0].id),
      userId: String(rows[0].user_id),
      newValue: {
        amount: rows[0].amount,
        net_amount: rows[0].net_amount,
        new_balance: rows[0].new_balance,
        source,
      },
      metadata: { source },
    })
  }

  if (rows.length === 0) {
    const existing = await sql`
      SELECT id, user_id, amount, net_amount, status
      FROM transactions
      WHERE id = ${transactionId}
      LIMIT 1
    `
    return {
      credited: false,
      transactionId,
      userId: existing[0]?.user_id,
      grossAmount: existing[0] ? Number(existing[0].amount) : undefined,
      netAmount: existing[0] ? Number(existing[0].net_amount) : undefined,
      previousStatus: existing[0]?.status,
    }
  }

  return {
    credited: true,
    transactionId: rows[0].id as string,
    userId: rows[0].user_id as string,
    grossAmount: Number(rows[0].amount),
    netAmount: Number(rows[0].net_amount),
    newBalance: Number(rows[0].new_balance),
    previousStatus: 'pending',
  }
}

import { sql } from "@/lib/db";
import { sendAuditLogToDiscord } from "@/lib/discord-webhook";

export type AuditActionType =
  | "login"
  | "logout"
  | "transaction"
  | "withdrawal"
  | "deposit"
  | "pix_key"
  | "profile_update"
  | "kyc"
  | "api_key"
  | "webhook"
  | "admin_action"
  | "reward"
  | "other";

export interface AuditLogParams {
  id?: string | null;
  userId?: string | null;
  userEmail?: string | null;
  userName?: string | null;
  action: string;
  actionType?: AuditActionType | string;
  entityType?: string | null;
  entityId?: string | null;
  description?: string | null;
  oldValue?: unknown;
  newValue?: unknown;
  metadata?: unknown;
  ipAddress?: string | null;
  userAgent?: string | null;
  notifyDiscord?: boolean;
  sendToDiscord?: boolean;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function toJsonbValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    try {
      JSON.parse(value);
      return value;
    } catch {
      return JSON.stringify(value);
    }
  }
  return JSON.stringify(value);
}

function asMetadata(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value === undefined ? {} : { value };
  }
  return { ...(value as Record<string, unknown>) };
}

/**
 * Cria o CTE de auditoria usado por consultas que precisam persistir o log na
 * mesma operação atômica da alteração financeira.
 *
 * As expressões SQL são definidas apenas pelo código do servidor; valores
 * dinâmicos continuam sendo parâmetros posicionais para evitar injeção.
 */
export function buildAuditLogCte(options: {
  parameterOffset: number;
  auditId: string;
  action: string;
  entityType: string;
  userIdExpression: string;
  entityIdExpression?: string;
  oldValueExpression?: string;
  newValueExpression: (parameter: (valueIndex: number) => string) => string;
  fromClause: string;
  parameterValues?: unknown[];
}): { text: string; values: unknown[] } {
  const parameter = (valueIndex: number) => `$${options.parameterOffset + valueIndex + 1}`;
  const values = [
    options.auditId,
    options.action,
    options.entityType,
    ...(options.parameterValues || []),
  ];

  return {
    text: `audited AS (
      INSERT INTO audit_logs (id, user_id, action, entity_type, entity_id, old_value, new_value, created_at)
      SELECT ${parameter(0)}, ${options.userIdExpression}, ${parameter(1)}, ${parameter(2)},
             ${options.entityIdExpression || "NULL"},
             ${options.oldValueExpression || "NULL"},
             ${options.newValueExpression(parameter)},
             NOW()
      ${options.fromClause}
      RETURNING entity_id
    )`,
    values,
  };
}

/** Persiste o log e agenda o embed somente depois de a gravação ser concluída. */
export async function recordAuditLog(params: AuditLogParams): Promise<boolean> {
  const entityType = params.entityType || params.actionType || "other";
  const rawEntityId = params.entityId || null;
  const entityId = isUuid(rawEntityId) ? rawEntityId : null;
  const metadata = asMetadata(params.metadata);

  // entity_id é UUID no schema. Chaves lógicas (por exemplo, uma setting ou
  // cargo) permanecem disponíveis nos metadados sem fazer a gravação falhar.
  if (rawEntityId && !entityId) metadata.entity_id = rawEntityId;

  const oldValue =
    params.oldValue !== undefined
      ? params.oldValue
      : params.userEmail || params.userName
        ? { email: params.userEmail, name: params.userName, description: params.description }
        : undefined;
  const newValue = params.newValue !== undefined ? params.newValue : metadata;
  const auditId = isUuid(params.id) ? params.id : crypto.randomUUID();
  const shouldNotify = params.notifyDiscord ?? params.sendToDiscord ?? true;

  try {
    const rows = await sql`
      INSERT INTO audit_logs (
        id, user_id, action, entity_type, entity_id,
        old_value, new_value, ip_address, user_agent, created_at
      )
      VALUES (
        ${auditId},
        ${params.userId || null},
        ${params.action},
        ${entityType},
        ${entityId},
        ${toJsonbValue(oldValue)},
        ${toJsonbValue(newValue)},
        ${params.ipAddress || null},
        ${params.userAgent || null},
        NOW()
      )
      RETURNING id, created_at
    `;

    if (shouldNotify && rows.length > 0) {
      sendAuditLogToDiscord({
        logId: String(rows[0].id || auditId),
        action: params.action,
        entityType,
        entityId: rawEntityId,
        userId: params.userId,
        description: params.description,
        oldValue,
        newValue,
        metadata,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
        createdAt: rows[0].created_at as string | Date | null,
      });
    }

    return true;
  } catch (error) {
    console.error("[Audit] Falha ao persistir log:", error);
    return false;
  }
}

// APIs legadas mantidas para os poucos consumidores externos existentes.
export async function createAuditLog(params: AuditLogParams): Promise<boolean> {
  return recordAuditLog(params);
}

export async function logAuditAction(params: AuditLogParams): Promise<boolean> {
  return recordAuditLog(params);
}

export async function logAuditActionServer(params: AuditLogParams): Promise<boolean> {
  return recordAuditLog(params);
}

export function getClientIp(request: Request): string | null {
  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor) return forwardedFor.split(",")[0].trim();
  return request.headers.get("x-real-ip") || null;
}

export function getUserAgent(request: Request): string | null {
  return request.headers.get("user-agent") || null;
}

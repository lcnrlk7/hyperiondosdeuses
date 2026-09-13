// Sistema de Logs para Discord - Hyperion Pay
// Envia logs em tempo real para webhooks do Discord com embeds personalizadas

// Importa waitUntil dinamicamente para evitar erro quando nao disponivel
let waitUntilFn: ((promise: Promise<unknown>) => void) | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const vercelFunctions = require("@vercel/functions");
  waitUntilFn = vercelFunctions.waitUntil;
} catch {
  // @vercel/functions nao disponivel (ambiente local)
}

// Webhook único para todos os avisos. A URL permanece somente no ambiente
// do servidor e nunca fica versionada no código-fonte.
const DISCORD_WEBHOOK_URL = process.env.DISCORD_SECURITY_WEBHOOK_URL?.trim() || undefined;

const DISCORD_WEBHOOKS: Record<string, string | undefined> = {
  sistema: DISCORD_WEBHOOK_URL,
  transacoes: DISCORD_WEBHOOK_URL,
  saques: DISCORD_WEBHOOK_URL,
  geral: DISCORD_WEBHOOK_URL,
  cadastros: DISCORD_WEBHOOK_URL,
  suporte: DISCORD_WEBHOOK_URL,
  seguranca: DISCORD_WEBHOOK_URL,
};

// Cargo mencionado nos alertas de segurança de alta criticidade.
const SECURITY_ROLE_IDS = ["1540496294504697876"];
const SECURITY_ROLE_MENTIONS = SECURITY_ROLE_IDS.map((id) => `<@&${id}>`).join(" ");

// Cores para os embeds
const COLORS = {
  success: 0x22c55e,    // Verde
  error: 0xef4444,      // Vermelho
  warning: 0xf59e0b,    // Amarelo
  info: 0x3b82f6,       // Azul
  primary: 0x4f46e5,    // Indigo (cor da Hyperion Pay)
  purple: 0x8b5cf6,     // Roxo
  pink: 0xec4899,       // Rosa
};

interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields?: Array<{
    name: string;
    value: string;
    inline?: boolean;
  }>;
  footer?: {
    text: string;
    icon_url?: string;
  };
  timestamp?: string;
  thumbnail?: {
    url: string;
  };
  author?: {
    name: string;
    icon_url?: string;
  };
}

interface DiscordWebhookPayload {
  username?: string;
  avatar_url?: string;
  content?: string;
  embeds?: DiscordEmbed[];
  allowed_mentions?: {
    parse?: Array<"roles" | "users" | "everyone">;
    roles?: string[];
    users?: string[];
  };
}

// Deduplicacao: como todos os canais agora apontam para o MESMO webhook,
// funcoes que antes enviavam para 2 canais (ex.: cadastros + geral) gerariam
// mensagens repetidas. Ignoramos envios identicos (mesma URL + payload) dentro
// de uma janela curta.
const _recentSends = new Map<string, number>();
const DEDUPE_WINDOW_MS = 5000;
let missingWebhookWarningLogged = false;

function isDuplicateSend(webhookUrl: string, payload: DiscordWebhookPayload): boolean {
  try {
    const key = webhookUrl + "|" + JSON.stringify(payload);
    const now = Date.now();
    // Limpa entradas antigas
    for (const [k, t] of _recentSends) {
      if (now - t > DEDUPE_WINDOW_MS) _recentSends.delete(k);
    }
    if (_recentSends.has(key)) return true;
    _recentSends.set(key, now);
    return false;
  } catch {
    return false;
  }
}

// Funcao base para enviar webhook (usa waitUntil para garantir execucao em serverless)
function sendDiscordWebhook(
  webhookUrl: string | undefined,
  payload: DiscordWebhookPayload
): void {
  if (!webhookUrl) {
    if (!missingWebhookWarningLogged) {
      missingWebhookWarningLogged = true;
      console.warn("[Discord Webhook] DISCORD_SECURITY_WEBHOOK_URL não configurada; envio ignorado.");
    }
    return;
  }

  // Evita mensagens duplicadas quando varios canais apontam para o mesmo webhook
  if (isDuplicateSend(webhookUrl, payload)) return;

  const sendRequest = async () => {
    try {
      const response = await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "Hyperion Pay Logs",
          avatar_url: "https://hyperionpay.com.br/mascote.png",
          ...payload,
        }),
      });
      
      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[Discord Webhook] Erro HTTP ${response.status}: ${errorText}`);
      }
    } catch (error) {
      console.error("[Discord Webhook] Erro ao enviar:", error);
    }
  };
  
  // Usa waitUntil para garantir que a funcao execute mesmo apos a resposta ser enviada
  if (waitUntilFn) {
    waitUntilFn(sendRequest());
  } else {
    // Fallback para ambiente local ou quando waitUntil nao esta disponivel
    sendRequest().catch(console.error);
  }
}

// Formatar valor em BRL
function formatBRL(value: number): string {
  return new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(value);
}

// Formatar data/hora
function formatDateTime(): string {
  return new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

// Mascara para documento
function maskDocument(doc: string): string {
  if (!doc) return "N/A";
  if (doc.length === 11) {
    return `${doc.slice(0, 3)}.***.***-${doc.slice(-2)}`;
  }
  return `${doc.slice(0, 2)}.***.***/${doc.slice(-4)}`;
}

// Mascara para email
function maskEmail(email: string): string {
  if (!email) return "N/A";
  const [user, domain] = email.split("@");
  if (user.length <= 3) return email;
  return `${user.slice(0, 3)}***@${domain}`;
}

function maskPixKey(value: string): string {
  if (!value) return "N/A";
  if (value.length <= 4) return "***";
  return `${value.slice(0, 2)}***${value.slice(-2)}`;
}

function sanitizeAuditValue(value: unknown, key = ""): unknown {
  if (value === null || value === undefined) return value;

  const normalizedKey = key.toLowerCase().replace(/[-_]/g, "");
  if (/(password|secret|token|apikey|authorization|webhook)/i.test(normalizedKey)) {
    return "[REDACTADO]";
  }
  if (normalizedKey.includes("email")) return maskEmail(String(value));
  if (/(cpf|cnpj|document)/i.test(normalizedKey)) return maskDocument(String(value));
  if (normalizedKey.includes("pixkey")) return maskPixKey(String(value));
  if (normalizedKey.includes("phone")) return maskPixKey(String(value));

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAuditValue(item, key));
  }
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([childKey, childValue]) => [
        childKey,
        sanitizeAuditValue(childValue, childKey),
      ]),
    );
  }
  return value;
}

function formatAuditValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  try {
    const sanitized = sanitizeAuditValue(value);
    const text = typeof sanitized === "string" ? sanitized : JSON.stringify(sanitized);
    return text.length > 900 ? `${text.slice(0, 897)}...` : text;
  } catch {
    return "[indisponível]";
  }
}

function auditSeverity(
  action: string,
  entityType?: string | null,
): "low" | "medium" | "high" | "critical" {
  const normalized = `${entityType || ""} ${action}`.toUpperCase();
  if (/(SQLI|XSS|ATTACK|INJECTION|CRITICAL|DOUBLE|RACE|FRAUD)/.test(normalized)) return "critical";
  if (/(SECURITY|BLOCKED|UNAUTHORIZED|FORBIDDEN|RATE[_ -]?LIMIT|SUSPICIOUS)/.test(normalized)) return "high";
  if (/(LOGIN[_ -]?FAILED|FAILED|DENIED|INVALID)/.test(normalized)) return "medium";
  return "low";
}

export interface AuditLogDiscordData {
  logId?: string | null;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  userId?: string | null;
  description?: string | null;
  oldValue?: unknown;
  newValue?: unknown;
  metadata?: unknown;
  ipAddress?: string | null;
  userAgent?: string | null;
  createdAt?: string | Date | null;
}

/** Envia um registro estruturado somente depois que ele já foi persistido. */
export function sendAuditLogToDiscord(data: AuditLogDiscordData): void {
  const severity = auditSeverity(data.action, data.entityType);
  const mentionRoles = severity === "high" || severity === "critical";
  const fields: DiscordEmbed["fields"] = [
    { name: "Ação", value: `\`${data.action}\``, inline: true },
    { name: "Severidade", value: severity.toUpperCase(), inline: true },
  ];

  if (data.entityType) fields.push({ name: "Entidade", value: data.entityType, inline: true });
  if (data.entityId) fields.push({ name: "ID da entidade", value: `\`${data.entityId}\``, inline: false });
  if (data.userId) fields.push({ name: "Usuário/ator", value: `\`${data.userId}\``, inline: true });
  if (data.description) fields.push({ name: "Descrição", value: formatAuditValue(data.description), inline: false });
  if (data.oldValue !== undefined) fields.push({ name: "Valor anterior", value: formatAuditValue(data.oldValue), inline: false });
  if (data.newValue !== undefined) fields.push({ name: "Novo valor", value: formatAuditValue(data.newValue), inline: false });
  if (data.metadata !== undefined) fields.push({ name: "Metadados", value: formatAuditValue(data.metadata), inline: false });
  if (data.ipAddress) fields.push({ name: "IP", value: `\`${data.ipAddress}\``, inline: true });
  if (data.userAgent) fields.push({ name: "User-Agent", value: formatAuditValue(data.userAgent), inline: false });

  const embed: DiscordEmbed = {
    title: "Registro de auditoria",
    description: data.createdAt ? `Registrado em ${new Date(data.createdAt).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}` : undefined,
    color: severity === "critical" ? COLORS.error : severity === "high" ? COLORS.warning : COLORS.info,
    fields,
    footer: { text: "Hyperion Pay • Auditoria" },
    timestamp: data.createdAt ? new Date(data.createdAt).toISOString() : new Date().toISOString(),
    author: { name: "Auditoria do sistema" },
  };

  sendDiscordWebhook(DISCORD_WEBHOOKS.seguranca, {
    content: mentionRoles ? SECURITY_ROLE_MENTIONS : undefined,
    embeds: [embed],
    allowed_mentions: mentionRoles ? { roles: SECURITY_ROLE_IDS } : { parse: [] },
  });
}

// ==================== LOGS DE TRANSACOES ====================

export function logNewTransaction(data: {
  transactionId: string;
  userName: string;
  userEmail: string;
  amount: number;
  fee: number;
  netAmount: number;
  payerName?: string;
  payerDocument?: string;
  description?: string;
  route: string;
  status: string;
}): void {
  const embed: DiscordEmbed = {
    title: "Nova Transacao PIX Criada",
    color: COLORS.warning,
    fields: [
      { name: "ID da Transacao", value: `\`${data.transactionId}\``, inline: false },
      { name: "Usuario", value: data.userName || "N/A", inline: true },
      { name: "Email", value: maskEmail(data.userEmail), inline: true },
      { name: "Rota", value: data.route.toUpperCase(), inline: true },
      { name: "Valor Bruto", value: formatBRL(data.amount), inline: true },
      { name: "Taxa", value: formatBRL(data.fee), inline: true },
      { name: "Valor Liquido", value: formatBRL(data.netAmount), inline: true },
      { name: "Pagador", value: data.payerName || "N/A", inline: true },
      { name: "CPF/CNPJ", value: maskDocument(data.payerDocument || ""), inline: true },
      { name: "Status", value: "`AGUARDANDO PAGAMENTO`", inline: true },
    ],
    footer: { text: `Hyperion Pay • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    thumbnail: { url: "https://cdn-icons-png.flaticon.com/512/6404/6404655.png" },
    author: { name: "Sistema de Transacoes", icon_url: "https://cdn-icons-png.flaticon.com/512/2489/2489756.png" },
  };

  if (data.description) {
    embed.fields?.push({ name: "Descricao", value: data.description, inline: false });
  }

  // Webhook unico (fire-and-forget com waitUntil)
  sendDiscordWebhook(DISCORD_WEBHOOK_URL, { embeds: [embed] });
}

export function logTransactionStatusUpdate(data: {
  transactionId: string;
  userName: string;
  userEmail: string;
  amount: number;
  oldStatus: string;
  newStatus: string;
  payerName?: string;
}): void {
  const isCompleted = data.newStatus === "completed";
  const isFailed = data.newStatus === "failed" || data.newStatus === "expired";

  const embed: DiscordEmbed = {
    title: isCompleted ? "PIX Pago - Saldo Creditado" : isFailed ? "Transacao Falhou" : "Status Atualizado",
    color: isCompleted ? COLORS.success : isFailed ? COLORS.error : COLORS.warning,
    fields: [
      { name: "ID da Transacao", value: `\`${data.transactionId}\``, inline: false },
      { name: "Usuario", value: data.userName || "N/A", inline: true },
      { name: "Email", value: maskEmail(data.userEmail), inline: true },
      { name: "Valor", value: formatBRL(data.amount), inline: true },
      { name: "Status Anterior", value: `\`${data.oldStatus.toUpperCase()}\``, inline: true },
      { name: "Novo Status", value: `\`${data.newStatus.toUpperCase()}\``, inline: true },
      { name: "Pagador", value: data.payerName || "N/A", inline: true },
    ],
    footer: { text: `Hyperion Pay • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    author: { name: "Atualizacao de Transacao", icon_url: "https://cdn-icons-png.flaticon.com/512/1827/1827933.png" },
  };

  sendDiscordWebhook(DISCORD_WEBHOOK_URL, { embeds: [embed] });
}

// ==================== LOGS DE SAQUES ====================

export function logWithdrawalRequest(data: {
  withdrawalId: string;
  userName: string;
  userEmail: string;
  userDocument?: string;
  amount: number;
  fee: number;
  netAmount: number;
  pixKey: string;
  pixKeyType: string;
}): void {
  const embed: DiscordEmbed = {
    title: "Nova Solicitacao de Saque",
    color: COLORS.warning,
    fields: [
      { name: "ID do Saque", value: `\`${data.withdrawalId}\``, inline: false },
      { name: "Usuario", value: data.userName || "N/A", inline: true },
      { name: "Email", value: maskEmail(data.userEmail), inline: true },
      { name: "CPF/CNPJ", value: maskDocument(data.userDocument || ""), inline: true },
      { name: "Valor Bruto", value: formatBRL(data.amount), inline: true },
      { name: "Taxa", value: formatBRL(data.fee), inline: true },
      { name: "Valor Liquido", value: formatBRL(data.netAmount), inline: true },
      { name: "Tipo Chave PIX", value: data.pixKeyType.toUpperCase(), inline: true },
      { name: "Chave PIX", value: `\`${data.pixKey}\``, inline: true },
      { name: "Status", value: "`PENDENTE`", inline: true },
    ],
    footer: { text: `Hyperion Pay • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    thumbnail: { url: "https://cdn-icons-png.flaticon.com/512/2830/2830284.png" },
    author: { name: "Sistema de Saques", icon_url: "https://cdn-icons-png.flaticon.com/512/2489/2489756.png" },
  };

  sendDiscordWebhook(DISCORD_WEBHOOK_URL, { embeds: [embed] });
}

export function logWithdrawalStatusUpdate(data: {
  withdrawalId: string;
  userName: string;
  userEmail: string;
  amount: number;
  netAmount: number;
  oldStatus: string;
  newStatus: string;
  pixKey: string;
  adminName?: string;
}): void {
  const isCompleted = data.newStatus === "completed";
  const isRejected = data.newStatus === "rejected" || data.newStatus === "failed";

  const embed: DiscordEmbed = {
    title: isCompleted ? "Saque Concluido" : isRejected ? "Saque Rejeitado" : "Saque em Processamento",
    color: isCompleted ? COLORS.success : isRejected ? COLORS.error : COLORS.info,
    fields: [
      { name: "ID do Saque", value: `\`${data.withdrawalId}\``, inline: false },
      { name: "Usuario", value: data.userName || "N/A", inline: true },
      { name: "Email", value: maskEmail(data.userEmail), inline: true },
      { name: "Valor Liquido", value: formatBRL(data.netAmount), inline: true },
      { name: "Status Anterior", value: `\`${data.oldStatus.toUpperCase()}\``, inline: true },
      { name: "Novo Status", value: `\`${data.newStatus.toUpperCase()}\``, inline: true },
      { name: "Chave PIX", value: `\`${data.pixKey}\``, inline: true },
    ],
    footer: { text: `Hyperion Pay • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    author: { name: "Atualizacao de Saque", icon_url: "https://cdn-icons-png.flaticon.com/512/1827/1827933.png" },
  };

  if (data.adminName) {
    embed.fields?.push({ name: "Aprovado por", value: data.adminName, inline: true });
  }

  sendDiscordWebhook(DISCORD_WEBHOOK_URL, { embeds: [embed] });
}

// ==================== LOGS DE CADASTROS E KYC ====================

export function logNewUser(data: {
  userId: string;
  name: string;
  email: string;
  document?: string;
  phone?: string;
  referralCode?: string;
  referredBy?: string;
}): void {
  const embed: DiscordEmbed = {
    title: "Novo Usuario Cadastrado",
    color: COLORS.primary,
    fields: [
      { name: "ID do Usuario", value: `\`${data.userId}\``, inline: false },
      { name: "Nome", value: data.name || "N/A", inline: true },
      { name: "Email", value: data.email, inline: true },
      { name: "CPF/CNPJ", value: maskDocument(data.document || ""), inline: true },
      { name: "Telefone", value: data.phone || "N/A", inline: true },
      { name: "Codigo Indicacao", value: data.referralCode || "N/A", inline: true },
    ],
    footer: { text: `Hyperion Pay • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    thumbnail: { url: "https://cdn-icons-png.flaticon.com/512/1077/1077114.png" },
    author: { name: "Sistema de Cadastro", icon_url: "https://cdn-icons-png.flaticon.com/512/681/681392.png" },
  };

  if (data.referredBy) {
    embed.fields?.push({ name: "Indicado por", value: data.referredBy, inline: true });
  }

  sendDiscordWebhook(DISCORD_WEBHOOKS.cadastros, { embeds: [embed] });
  sendDiscordWebhook(DISCORD_WEBHOOKS.geral, { embeds: [embed] });
}

export function logKYCSubmission(data: {
  userId: string;
  userName: string;
  userEmail: string;
  documentType: string;
  documentsCount: number;
}): void {
  const embed: DiscordEmbed = {
    title: "Nova Solicitacao de KYC",
    color: COLORS.info,
    fields: [
      { name: "ID do Usuario", value: `\`${data.userId}\``, inline: false },
      { name: "Nome", value: data.userName || "N/A", inline: true },
      { name: "Email", value: maskEmail(data.userEmail), inline: true },
      { name: "Tipo de Documento", value: data.documentType || "N/A", inline: true },
      { name: "Documentos Enviados", value: `${data.documentsCount} arquivo(s)`, inline: true },
      { name: "Status", value: "`PENDENTE`", inline: true },
    ],
    footer: { text: `Hyperion Pay • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    thumbnail: { url: "https://cdn-icons-png.flaticon.com/512/4436/4436481.png" },
    author: { name: "Sistema de KYC", icon_url: "https://cdn-icons-png.flaticon.com/512/6195/6195699.png" },
  };

  sendDiscordWebhook(DISCORD_WEBHOOKS.cadastros, { embeds: [embed] });
  sendDiscordWebhook(DISCORD_WEBHOOKS.geral, { embeds: [embed] });
}

export function logKYCStatusUpdate(data: {
  userId: string;
  userName: string;
  userEmail: string;
  oldStatus: string;
  newStatus: string;
  adminName?: string;
  reason?: string;
}): void {
  const isApproved = data.newStatus === "approved";
  const isRejected = data.newStatus === "rejected";

  const embed: DiscordEmbed = {
    title: isApproved ? "KYC Aprovado" : isRejected ? "KYC Rejeitado" : "KYC em Analise",
    color: isApproved ? COLORS.success : isRejected ? COLORS.error : COLORS.warning,
    fields: [
      { name: "ID do Usuario", value: `\`${data.userId}\``, inline: false },
      { name: "Nome", value: data.userName || "N/A", inline: true },
      { name: "Email", value: maskEmail(data.userEmail), inline: true },
      { name: "Status Anterior", value: `\`${data.oldStatus.toUpperCase()}\``, inline: true },
      { name: "Novo Status", value: `\`${data.newStatus.toUpperCase()}\``, inline: true },
    ],
    footer: { text: `Hyperion Pay • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    author: { name: "Atualizacao de KYC", icon_url: "https://cdn-icons-png.flaticon.com/512/1827/1827933.png" },
  };

  if (data.adminName) {
    embed.fields?.push({ name: "Analisado por", value: data.adminName, inline: true });
  }
  if (data.reason) {
    embed.fields?.push({ name: "Motivo", value: data.reason, inline: false });
  }

  sendDiscordWebhook(DISCORD_WEBHOOKS.cadastros, { embeds: [embed] });
  sendDiscordWebhook(DISCORD_WEBHOOKS.geral, { embeds: [embed] });
}

// ==================== LOGS DE SISTEMA ====================

export function logSystemEvent(data: {
  title: string;
  description: string;
  type: "info" | "warning" | "error" | "success";
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
}): void {
  const colorMap = {
    info: COLORS.info,
    warning: COLORS.warning,
    error: COLORS.error,
    success: COLORS.success,
  };

  const iconMap = {
    info: "https://cdn-icons-png.flaticon.com/512/1827/1827370.png",
    warning: "https://cdn-icons-png.flaticon.com/512/564/564619.png",
    error: "https://cdn-icons-png.flaticon.com/512/753/753345.png",
    success: "https://cdn-icons-png.flaticon.com/512/845/845646.png",
  };

  const embed: DiscordEmbed = {
    title: data.title,
    description: data.description,
    color: colorMap[data.type],
    fields: data.fields || [],
    footer: { text: `Hyperion Pay • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    author: { name: "Sistema Hyperion Pay", icon_url: iconMap[data.type] },
  };

  sendDiscordWebhook(DISCORD_WEBHOOKS.sistema, { embeds: [embed] });
  sendDiscordWebhook(DISCORD_WEBHOOKS.geral, { embeds: [embed] });
}

export function logAdminAction(data: {
  adminName: string;
  adminEmail: string;
  action: string;
  target?: string;
  details?: string;
}): void {
  const embed: DiscordEmbed = {
    title: "Acao Administrativa",
    color: COLORS.purple,
    fields: [
      { name: "Admin", value: data.adminName || "N/A", inline: true },
      { name: "Email", value: maskEmail(data.adminEmail), inline: true },
      { name: "Acao", value: data.action, inline: false },
    ],
    footer: { text: `Hyperion Pay • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    thumbnail: { url: "https://cdn-icons-png.flaticon.com/512/3135/3135715.png" },
    author: { name: "Painel Admin", icon_url: "https://cdn-icons-png.flaticon.com/512/2099/2099058.png" },
  };

  if (data.target) {
    embed.fields?.push({ name: "Alvo", value: data.target, inline: true });
  }
  if (data.details) {
    embed.fields?.push({ name: "Detalhes", value: data.details, inline: false });
  }

  sendDiscordWebhook(DISCORD_WEBHOOKS.sistema, { embeds: [embed] });
  sendDiscordWebhook(DISCORD_WEBHOOKS.geral, { embeds: [embed] });
}

export function logLogin(data: {
  userId: string;
  userName: string;
  userEmail: string;
  ip?: string;
  location?: string;
  locationFlag?: string;
  userAgent?: string;
  isAdmin?: boolean;
  isNewDevice?: boolean;
  }): void {
  const embed: DiscordEmbed = {
    title: data.isAdmin ? "Login Admin" : "Login de Usuario",
    color: data.isAdmin ? COLORS.purple : COLORS.info,
    fields: [
      { name: "ID", value: `\`${data.userId}\``, inline: false },
      { name: "Nome", value: data.userName || "N/A", inline: true },
      { name: "Email", value: maskEmail(data.userEmail), inline: true },
      { name: "IP", value: `\`${data.ip || "N/A"}\``, inline: true },
    ],
    footer: { text: `Hyperion Pay • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    author: { name: "Sistema de Login", icon_url: "https://cdn-icons-png.flaticon.com/512/2889/2889676.png" },
  };

  if (data.location) {
    const flag = data.locationFlag ? `${data.locationFlag} ` : "";
    embed.fields?.push({ name: "Localizacao", value: `${flag}${data.location}`, inline: true });
  }

  if (data.isNewDevice) {
    embed.fields?.push({ name: "Alerta", value: "🆕 Novo dispositivo/local", inline: true });
  }

  if (data.userAgent) {
    const ua = data.userAgent.length > 50 ? data.userAgent.slice(0, 50) + "..." : data.userAgent;
    embed.fields?.push({ name: "Dispositivo", value: ua, inline: false });
  }

  sendDiscordWebhook(DISCORD_WEBHOOK_URL, { embeds: [embed] });
}

// ==================== LOGS DE SEGURANCA ====================

/**
 * Aviso de SEGURANCA / VULNERABILIDADE.
 * Envia um embed destacado ao canal de seguranca e MARCA os cargos
 * responsaveis. Use para: tentativas de saque sem permissao, bloqueios
 * anti-fraude, race conditions, ataques (SQLi/XSS), rate limit estourado,
 * login bloqueado, etc.
 */
export function logSecurityEvent(data: {
  title: string;
  action: string;
  severity: "low" | "medium" | "high" | "critical";
  description?: string;
  userId?: string | null;
  userEmail?: string | null;
  ip?: string;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
}): void {
  const severityConfig = {
    low: { color: COLORS.info, emoji: "🟢", label: "BAIXA" },
    medium: { color: COLORS.warning, emoji: "🟡", label: "MEDIA" },
    high: { color: 0xf97316, emoji: "🟠", label: "ALTA" },
    critical: { color: COLORS.error, emoji: "🔴", label: "CRITICA" },
  } as const;
  const cfg = severityConfig[data.severity] || severityConfig.medium;

  const fields: DiscordEmbed["fields"] = [
    { name: "Evento", value: `\`${data.action}\``, inline: true },
    { name: "Severidade", value: `${cfg.emoji} **${cfg.label}**`, inline: true },
  ];
  if (data.ip) fields.push({ name: "IP", value: `\`${data.ip}\``, inline: true });
  if (data.userEmail) fields.push({ name: "Usuario", value: maskEmail(data.userEmail), inline: true });
  if (data.userId) fields.push({ name: "ID", value: `\`${data.userId}\``, inline: true });
  if (data.fields) fields.push(...data.fields);

  const embed: DiscordEmbed = {
    title: `🛡️ ${data.title}`,
    description: data.description,
    color: cfg.color,
    fields,
    footer: { text: `Hyperion Pay • Seguranca • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    author: {
      name: "Alerta de Seguranca",
      icon_url: "https://cdn-icons-png.flaticon.com/512/2716/2716652.png",
    },
  };

  // Alertas HIGH/CRITICAL marcam os cargos responsaveis
  const mentionRoles = data.severity === "high" || data.severity === "critical";

  sendDiscordWebhook(DISCORD_WEBHOOKS.seguranca, {
    content: mentionRoles ? SECURITY_ROLE_MENTIONS : undefined,
    embeds: [embed],
    allowed_mentions: mentionRoles ? { roles: SECURITY_ROLE_IDS } : { parse: [] },
  });
}

export function logAPIUsage(data: {
  userId: string;
  userName: string;
  endpoint: string;
  method: string;
  statusCode: number;
  amount?: number;
}): void {
  const isSuccess = data.statusCode >= 200 && data.statusCode < 300;

  const embed: DiscordEmbed = {
    title: "Uso da API",
    color: isSuccess ? COLORS.success : COLORS.error,
    fields: [
      { name: "Usuario", value: data.userName || "N/A", inline: true },
      { name: "Endpoint", value: `\`${data.method} ${data.endpoint}\``, inline: false },
      { name: "Status", value: `\`${data.statusCode}\``, inline: true },
    ],
    footer: { text: `Hyperion Pay • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    author: { name: "API Gateway", icon_url: "https://cdn-icons-png.flaticon.com/512/4248/4248443.png" },
  };

  if (data.amount) {
    embed.fields?.push({ name: "Valor", value: formatBRL(data.amount), inline: true });
  }

  sendDiscordWebhook(DISCORD_WEBHOOKS.sistema, { embeds: [embed] });
}

// ==================== LOGS DE AFILIADOS ====================

export function logAffiliateCommission(data: {
  affiliateId: string;
  affiliateName: string;
  affiliateEmail: string;
  referredUserName: string;
  transactionAmount: number;
  commissionAmount: number;
  commissionRate: number;
}): void {
  const embed: DiscordEmbed = {
    title: "Comissao de Afiliado",
    color: COLORS.pink,
    fields: [
      { name: "Afiliado", value: data.affiliateName || "N/A", inline: true },
      { name: "Email", value: maskEmail(data.affiliateEmail), inline: true },
      { name: "Usuario Indicado", value: data.referredUserName || "N/A", inline: true },
      { name: "Valor da Transacao", value: formatBRL(data.transactionAmount), inline: true },
      { name: "Taxa de Comissao", value: `${data.commissionRate}%`, inline: true },
      { name: "Comissao Recebida", value: formatBRL(data.commissionAmount), inline: true },
    ],
    footer: { text: `Hyperion Pay • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    thumbnail: { url: "https://cdn-icons-png.flaticon.com/512/3135/3135706.png" },
    author: { name: "Sistema de Afiliados", icon_url: "https://cdn-icons-png.flaticon.com/512/3135/3135789.png" },
  };

  sendDiscordWebhook(DISCORD_WEBHOOKS.transacoes, { embeds: [embed] });
  sendDiscordWebhook(DISCORD_WEBHOOKS.geral, { embeds: [embed] });
}

// ==================== LOGS DE CHECKOUT ====================

export function logCheckoutCreated(data: {
  checkoutId: string;
  userName: string;
  userEmail: string;
  productName: string;
  amount: number;
  checkoutUrl: string;
}): void {
  const embed: DiscordEmbed = {
    title: "Novo Checkout Criado",
    color: COLORS.info,
    fields: [
      { name: "ID do Checkout", value: `\`${data.checkoutId}\``, inline: false },
      { name: "Usuario", value: data.userName || "N/A", inline: true },
      { name: "Email", value: maskEmail(data.userEmail), inline: true },
      { name: "Produto", value: data.productName || "N/A", inline: true },
      { name: "Valor", value: formatBRL(data.amount), inline: true },
    ],
    footer: { text: `Hyperion Pay • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    author: { name: "Sistema de Checkout", icon_url: "https://cdn-icons-png.flaticon.com/512/3144/3144456.png" },
  };

  sendDiscordWebhook(DISCORD_WEBHOOKS.geral, { embeds: [embed] });
}

// ==================== LOGS DE WEBHOOK ====================

export function logWebhookReceived(data: {
  source: string;
  transactionId: string;
  status: string;
  amount?: number;
}): void {
  const embed: DiscordEmbed = {
    title: "Webhook Recebido",
    color: COLORS.info,
    fields: [
      { name: "Origem", value: data.source.toUpperCase(), inline: true },
      { name: "ID Transacao", value: `\`${data.transactionId}\``, inline: true },
      { name: "Status", value: `\`${data.status.toUpperCase()}\``, inline: true },
    ],
    footer: { text: `Hyperion Pay • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    author: { name: "Webhook Gateway", icon_url: "https://cdn-icons-png.flaticon.com/512/4248/4248443.png" },
  };

  if (data.amount) {
    embed.fields?.push({ name: "Valor", value: formatBRL(data.amount), inline: true });
  }

  sendDiscordWebhook(DISCORD_WEBHOOKS.sistema, { embeds: [embed] });
}

// ==================== LOGS DE SUPORTE/TICKETS ====================

const TICKET_CATEGORY_LABELS: Record<string, string> = {
  technical: "Tecnico",
  financial: "Financeiro",
  account: "Conta",
  integration: "Integracao",
  other: "Outro",
};

const TICKET_PRIORITY_LABELS: Record<string, string> = {
  low: "Baixa",
  normal: "Normal",
  high: "Alta",
  urgent: "Urgente",
};

const TICKET_PRIORITY_EMOJIS: Record<string, string> = {
  low: "🟢",
  normal: "🟡",
  high: "🟠",
  urgent: "🔴",
};

export function logNewTicket(data: {
  ticketId: string;
  subject: string;
  category: string;
  priority: string;
  message: string;
  userName: string;
  userEmail: string;
}): void {
  const priorityEmoji = TICKET_PRIORITY_EMOJIS[data.priority] || "🟡";
  const isUrgent = data.priority === "urgent" || data.priority === "high";

  const embed: DiscordEmbed = {
    title: "🎫 Novo Ticket de Suporte",
    description: `**${data.subject}**`,
    color: isUrgent ? COLORS.error : COLORS.primary,
    fields: [
      { name: "👤 Usuario", value: data.userName || "N/A", inline: true },
      { name: "📧 Email", value: data.userEmail, inline: true },
      { name: "📂 Categoria", value: TICKET_CATEGORY_LABELS[data.category] || data.category, inline: true },
      { name: `${priorityEmoji} Prioridade`, value: TICKET_PRIORITY_LABELS[data.priority] || data.priority, inline: true },
      { name: "🔗 ID", value: `\`${data.ticketId.slice(0, 8)}...\``, inline: true },
      { name: "📊 Status", value: "`ABERTO`", inline: true },
      { 
        name: "💬 Mensagem", 
        value: data.message.length > 500 ? data.message.substring(0, 500) + "..." : data.message, 
        inline: false 
      },
    ],
    footer: { text: `Hyperion Pay Suporte • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    thumbnail: { url: "https://cdn-icons-png.flaticon.com/512/3062/3062634.png" },
    author: { name: "Central de Suporte", icon_url: "https://cdn-icons-png.flaticon.com/512/1067/1067566.png" },
  };

  sendDiscordWebhook(DISCORD_WEBHOOKS.suporte, { embeds: [embed] });
}

export function logTicketClosed(data: {
  ticketId: string;
  subject: string;
  status: string;
  userName: string;
  userEmail: string;
  closedBy: "user" | "admin";
  adminName?: string;
}): void {
  const isResolved = data.status === "resolved";
  const statusEmoji = isResolved ? "✅" : "🔒";
  const statusText = isResolved ? "RESOLVIDO" : "ENCERRADO";
  const closedByText = data.closedBy === "user" 
    ? "Encerrado pelo usuario" 
    : `Encerrado por ${data.adminName || "Admin"}`;

  const embed: DiscordEmbed = {
    title: `${statusEmoji} Ticket ${isResolved ? "Resolvido" : "Encerrado"}`,
    description: `**${data.subject}**`,
    color: isResolved ? COLORS.info : COLORS.success,
    fields: [
      { name: "👤 Usuario", value: data.userName || "N/A", inline: true },
      { name: "📧 Email", value: data.userEmail, inline: true },
      { name: "🔗 ID", value: `\`${data.ticketId.slice(0, 8)}...\``, inline: true },
      { name: "📊 Status", value: `\`${statusText}\``, inline: true },
      { name: "🔐 Acao", value: closedByText, inline: true },
    ],
    footer: { text: `Hyperion Pay Suporte • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    thumbnail: { url: isResolved 
      ? "https://cdn-icons-png.flaticon.com/512/5610/5610944.png" 
      : "https://cdn-icons-png.flaticon.com/512/4436/4436481.png" 
    },
    author: { name: "Central de Suporte", icon_url: "https://cdn-icons-png.flaticon.com/512/1067/1067566.png" },
  };

  sendDiscordWebhook(DISCORD_WEBHOOKS.suporte, { embeds: [embed] });
}

export function logTicketAdminReply(data: {
  ticketId: string;
  subject: string;
  userName: string;
  adminName: string;
  message: string;
}): void {
  const embed: DiscordEmbed = {
    title: "💬 Nova Resposta do Suporte",
    description: `**${data.subject}**`,
    color: COLORS.purple,
    fields: [
      { name: "👤 Usuario", value: data.userName || "N/A", inline: true },
      { name: "🛡️ Atendente", value: data.adminName, inline: true },
      { name: "🔗 ID", value: `\`${data.ticketId.slice(0, 8)}...\``, inline: true },
      { 
        name: "💬 Resposta", 
        value: data.message.length > 500 ? data.message.substring(0, 500) + "..." : data.message, 
        inline: false 
      },
    ],
    footer: { text: `Hyperion Pay Suporte • ${formatDateTime()}` },
    timestamp: new Date().toISOString(),
    author: { name: "Central de Suporte", icon_url: "https://cdn-icons-png.flaticon.com/512/1067/1067566.png" },
  };

  sendDiscordWebhook(DISCORD_WEBHOOKS.suporte, { embeds: [embed] });
}

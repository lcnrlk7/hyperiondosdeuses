/**
 * Integração com a adquirente VortexPag
 * Documentação: https://api.vortexpag.com
 *
 * Autenticação: HTTP Basic Auth (publicKey:secretKey em Base64)
 * Valores monetários: sempre em centavos (inteiro) na API da VortexPag.
 * Idempotência: toda escrita exige o header x-idempotency-key.
 */

const DEFAULT_BASE_URL = "https://api.vortexpag.com";

export interface VortexPayConfig {
  publicKey: string;
  secretKey: string;
  baseUrl?: string;
}

export interface VortexPayPixResult {
  success: boolean;
  transactionId?: string;
  qrCode?: string; // copia e cola (EMV)
  expiresAt?: string;
  amount?: number; // em reais
  fee?: number; // em reais
  status?: string; // status interno mapeado
  error?: string;
  latencyMs?: number;
}

export interface VortexPayBalance {
  success: boolean;
  available?: number; // em reais
  error?: string;
}

export interface VortexPayWithdrawalResult {
  success: boolean;
  withdrawalId?: string;
  status?: string; // status interno mapeado
  fee?: number;
  error?: string;
}

// Mapeia os status de cobranca PIX (cash-in) da VortexPag para os status internos
export const VORTEXPAY_PIX_STATUS_MAP: Record<string, string> = {
  PENDING: "pending",
  APPROVED: "completed",
  FAILED: "failed",
  REFUNDED: "refunded",
  CANCELED: "cancelled",
};

// Mapeia os status de saque (cash-out) da VortexPag para os status internos
export const VORTEXPAY_WITHDRAWAL_STATUS_MAP: Record<string, string> = {
  PENDING_APPROVAL: "pending",
  PENDING: "pending",
  PROCESSING: "processing",
  SETTLED: "completed",
  REFUSED: "failed",
  RETURNED: "failed",
};

function toPixKeyTypeLower(internal: string): "cpf" | "cnpj" | "email" | "phone" | "evp" {
  switch ((internal || "").toUpperCase()) {
    case "CPF":
      return "cpf";
    case "CNPJ":
      return "cnpj";
    case "EMAIL":
      return "email";
    case "TELEFONE":
      return "phone";
    default:
      return "evp";
  }
}

export class VortexPay {
  private publicKey: string;
  private secretKey: string;
  private baseUrl: string;

  constructor(config: VortexPayConfig) {
    this.publicKey = config.publicKey;
    this.secretKey = config.secretKey;
    this.baseUrl = (config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  }

  private authHeader(): string {
    const token = Buffer.from(`${this.publicKey}:${this.secretKey}`).toString("base64");
    return `Basic ${token}`;
  }

  private async request<T>(
    endpoint: string,
    options: RequestInit & { idempotencyKey?: string } = {},
  ): Promise<{ data: T; status: number }> {
    const url = `${this.baseUrl}${endpoint}`;
    const headers: Record<string, string> = {
      Authorization: this.authHeader(),
      "Content-Type": "application/json",
      ...(options.headers as Record<string, string> | undefined),
    };
    if (options.idempotencyKey) {
      headers["x-idempotency-key"] = options.idempotencyKey;
    }

    const response = await fetch(url, { ...options, headers });

    const text = await response.text();
    let data: T;
    try {
      data = text ? (JSON.parse(text) as T) : ({} as T);
    } catch {
      throw new Error("Resposta inválida da API VortexPag");
    }

    if (!response.ok) {
      const err = data as { message?: string; error?: string };
      throw new Error(err?.message || err?.error || `Erro na API VortexPag (${response.status})`);
    }

    return { data, status: response.status };
  }

  /**
   * Cria uma cobrança PIX via POST /payments/pix
   * @param valor Valor em reais (convertido internamente para centavos)
   */
  async createPix(params: {
    valor: number;
    clienteNome: string;
    clienteDocumento: string;
    descricao?: string;
    externalReference?: string;
    expiresInSeconds?: number;
    idempotencyKey: string;
  }): Promise<VortexPayPixResult> {
    const started = Date.now();
    try {
      const { data } = await this.request<Record<string, any>>("/payments/pix", {
        method: "POST",
        idempotencyKey: params.idempotencyKey,
        body: JSON.stringify({
          amount: Math.round(Number(params.valor) * 100),
          customer: {
            name: params.clienteNome,
            document: (params.clienteDocumento || "").replace(/\D/g, ""),
          },
          description: params.descricao,
          externalReference: params.externalReference,
          expiresInSeconds: params.expiresInSeconds,
        }),
      });

      const venda = data.data || data;
      const rawStatus = String(venda.status || "PENDING").toUpperCase();

      return {
        success: true,
        transactionId: String(venda.id || ""),
        qrCode: venda.copyPasteCode || venda.qrCode || undefined,
        expiresAt: venda.expiresAt || undefined,
        amount: Number(venda.amount || 0) / 100,
        fee: Number(venda.feeCents || 0) / 100,
        status: VORTEXPAY_PIX_STATUS_MAP[rawStatus] || rawStatus.toLowerCase(),
        latencyMs: Date.now() - started,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Erro ao criar pagamento PIX",
        latencyMs: Date.now() - started,
      };
    }
  }

  /**
   * Consulta o status de uma cobrança PIX via GET /payments/pix/:id
   */
  async getPix(id: string): Promise<VortexPayPixResult> {
    try {
      const { data } = await this.request<Record<string, any>>(`/payments/pix/${encodeURIComponent(id)}`, {
        method: "GET",
      });
      const venda = data.data || data;
      const rawStatus = String(venda.status || "PENDING").toUpperCase();
      return {
        success: true,
        transactionId: String(venda.id || id),
        amount: Number(venda.amount || 0) / 100,
        fee: Number(venda.feeCents || 0) / 100,
        status: VORTEXPAY_PIX_STATUS_MAP[rawStatus] || rawStatus.toLowerCase(),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Erro ao consultar pagamento",
      };
    }
  }

  /**
   * Consulta saldo via GET /account/balance
   */
  async getBalance(): Promise<VortexPayBalance> {
    try {
      const { data } = await this.request<Record<string, any>>("/account/balance", { method: "GET" });
      const payload = data.data || data;
      return {
        success: true,
        available: Number(payload.balanceCents || 0) / 100,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Erro ao consultar saldo",
      };
    }
  }

  /**
   * Solicita um saque PIX via POST /withdrawals
   */
  async requestWithdrawal(params: {
    valor: number;
    chavePix: string;
    chavePixTipo: string; // tipo interno (CPF/CNPJ/EMAIL/TELEFONE/CHAVE_ALEATORIA)
    descricao?: string;
    idempotencyKey: string;
  }): Promise<VortexPayWithdrawalResult> {
    try {
      const { data } = await this.request<Record<string, any>>("/withdrawals", {
        method: "POST",
        idempotencyKey: params.idempotencyKey,
        body: JSON.stringify({
          amount: Math.round(Number(params.valor) * 100),
          pixKey: params.chavePix,
          pixKeyType: toPixKeyTypeLower(params.chavePixTipo),
          description: params.descricao,
        }),
      });

      const saque = data.data || data;
      const rawStatus = String(saque.status || "PENDING").toUpperCase();
      return {
        success: true,
        withdrawalId: String(saque.id || ""),
        status: VORTEXPAY_WITHDRAWAL_STATUS_MAP[rawStatus] || rawStatus.toLowerCase(),
        fee: Number(saque.feeCents || 0) / 100,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Erro ao solicitar saque",
      };
    }
  }

  /**
   * Consulta o status de um saque via GET /withdrawals/:id
   */
  async getWithdrawal(id: string): Promise<VortexPayWithdrawalResult> {
    try {
      const { data } = await this.request<Record<string, any>>(`/withdrawals/${encodeURIComponent(id)}`, {
        method: "GET",
      });
      const saque = data.data || data;
      const rawStatus = String(saque.status || "PENDING").toUpperCase();
      return {
        success: true,
        withdrawalId: String(saque.id || id),
        status: VORTEXPAY_WITHDRAWAL_STATUS_MAP[rawStatus] || rawStatus.toLowerCase(),
        fee: Number(saque.feeCents || 0) / 100,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Erro ao consultar saque",
      };
    }
  }

  /**
   * Faz um teste leve de conectividade/credenciais consultando o saldo.
   */
  async ping(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const started = Date.now();
    const balance = await this.getBalance();
    return { ok: balance.success, latencyMs: Date.now() - started, error: balance.error };
  }
}

/**
 * Detecta se uma adquirente usa a VortexPag.
 * O publicKey fica em api_key e o secretKey em api_secret.
 */
export function isVortexPay(config: { api_url?: string; code?: string }): boolean {
  const url = (config.api_url || "").toLowerCase();
  const code = (config.code || "").toLowerCase();
  return url.includes("vortexpag.com") || code.startsWith("vortexpay") || code.startsWith("vortex_pag") || code.startsWith("vortexpag");
}

import { verifyAdmin, accessDeniedResponse } from "@/lib/admin-auth";
import { sql } from "@/lib/db";
import { NextResponse } from "next/server";
import { MedusaOnline, isMedusaOnline } from "@/lib/acquirers/medusa-online";
import { VortexPay, isVortexPay } from "@/lib/acquirers/vortexpay";

/**
 * Teste em tempo real de uma adquirente.
 * Gera um PIX mínimo real para validar credenciais e roteamento.
 */
export async function POST(request: Request) {
  const admin = await verifyAdmin();
  if (!admin) return accessDeniedResponse();

  try {
    const { acquirerId } = await request.json();
    if (!acquirerId) {
      return NextResponse.json({ success: false, error: "acquirerId obrigatório" }, { status: 400 });
    }

    const rows = await sql`SELECT * FROM acquirers WHERE id = ${acquirerId} LIMIT 1`;
    if (rows.length === 0) {
      return NextResponse.json({ success: false, error: "Adquirente não encontrada" }, { status: 404 });
    }

    const acquirer = rows[0] as Record<string, any>;

    if (!isMedusaOnline(acquirer) && !isVortexPay(acquirer)) {
      return NextResponse.json(
        { success: false, error: "Teste disponível apenas para adquirentes Medusa Online e VortexPag" },
        { status: 400 },
      );
    }

    if (!acquirer.api_key) {
      return NextResponse.json({ success: false, error: "Adquirente sem API Key configurada" }, { status: 400 });
    }

    const started = Date.now();
    let result: {
      success: boolean;
      error?: string;
      latencyMs?: number;
      qrCode?: string;
      qrCodeBase64?: string;
      simulated?: boolean;
      status?: string;
      transactionId?: string;
    };

    if (isVortexPay(acquirer)) {
      if (!acquirer.api_secret) {
        return NextResponse.json({ success: false, error: "Adquirente sem Secret Key configurada" }, { status: 400 });
      }
      const client = new VortexPay({ publicKey: acquirer.api_key, secretKey: acquirer.api_secret, baseUrl: acquirer.api_url });
      result = await client.createPix({
        valor: 1,
        clienteNome: "Teste Hyperion Pay",
        clienteDocumento: "36009722004",
        descricao: "Teste de conexão da adquirente",
        idempotencyKey: `test-${acquirerId}-${Date.now()}`,
      });
    } else {
      const client = new MedusaOnline({ apiKey: acquirer.api_key, baseUrl: acquirer.api_url });
      result = await client.createPix({
        valor: 1,
        clienteNome: "Teste Hyperion Pay",
        clienteEmail: "teste@hyperionpay.com.br",
        clienteCpf: "36009722004",
        produto: "Teste de conexão da adquirente",
        idempotencyKey: `test-${acquirerId}-${Date.now()}`,
      });
    }
    const latencyMs = result.latencyMs ?? Date.now() - started;

    // Atualiza saúde da adquirente com base no teste
    await sql`
      UPDATE acquirers
      SET health_status = ${result.success ? "online" : "offline"},
          last_health_check = NOW(),
          avg_response_time = ${latencyMs}
      WHERE id = ${acquirerId}
    `;

    if (!result.success) {
      return NextResponse.json({
        success: false,
        error: result.error || "Falha ao gerar PIX de teste",
        latencyMs,
      });
    }

    return NextResponse.json({
      success: true,
      latencyMs,
      hasQrCode: Boolean(result.qrCode || result.qrCodeBase64),
      simulated: result.simulated,
      status: result.status,
      transactionId: result.transactionId,
    });
  } catch (error) {
    console.error("[admin/acquirers/test] Error:", error);
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : "Erro interno" },
      { status: 500 },
    );
  }
}

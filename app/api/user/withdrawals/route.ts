import { getCurrentUser } from "@/lib/auth";
import { sql } from "@/lib/db";
import { NextRequest, NextResponse } from "next/server";

// SEGURANCA: rota de criacao de saque DESCONTINUADA.
// Esta era uma implementacao duplicada e insegura: nao verificava KYC, prova de
// vida, conta bloqueada, anti-fraude nem rate limit, e debitava o saldo com
// "balance = balance - x" SEM a clausula "WHERE balance >= x", permitindo saldo
// negativo por corrida (double-spend). O app usa exclusivamente
// /api/withdrawals/create, que aplica todas as protecoes de forma atomica.
export async function POST() {
  return NextResponse.json(
    { error: "Endpoint descontinuado. Use /api/withdrawals/create." },
    { status: 410 }
  );
}

export async function GET(request: NextRequest) {
  try {
    const user = await getCurrentUser();

    if (!user) {
      return NextResponse.json({ error: "Não autorizado" }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const limit = parseInt(searchParams.get("limit") || "50");
    const status = searchParams.get("status");

    let withdrawals;

    if (status) {
      withdrawals = await sql`
        SELECT * FROM withdrawals 
        WHERE user_id = ${user.id} AND status = ${status}
        ORDER BY created_at DESC
        LIMIT ${limit}
      `;
    } else {
      withdrawals = await sql`
        SELECT * FROM withdrawals 
        WHERE user_id = ${user.id}
        ORDER BY created_at DESC
        LIMIT ${limit}
      `;
    }

    return NextResponse.json({ withdrawals: withdrawals || [] });
  } catch (error) {
    console.error("[v0] Error fetching user withdrawals:", error);
    return NextResponse.json(
      { error: "Erro ao buscar saques" },
      { status: 500 }
    );
  }
}

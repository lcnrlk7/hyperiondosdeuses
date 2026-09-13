import { NextRequest, NextResponse } from "next/server";
import { sql } from "@/lib/db";
import { verifyAdmin, accessDeniedResponse } from "@/lib/admin-auth";
import { recordAuditLog } from "@/lib/audit-logger";


// DELETE - Desativar 2FA de usuario (admin)
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const admin = await verifyAdmin();
    if (!admin) return accessDeniedResponse();

    const { id } = await params;

    // Verificar se usuario existe
    const user = await sql`SELECT id, email, name FROM profiles WHERE id = ${id}`;
    if (user.length === 0) {
      return NextResponse.json({ error: "Usuario nao encontrado" }, { status: 404 });
    }

    // Verificar se tem 2FA ativado
    const twoFA = await sql`SELECT id FROM two_factor_auth WHERE user_id = ${id}`;
    if (twoFA.length === 0) {
      return NextResponse.json({ error: "Usuario nao tem 2FA ativado" }, { status: 400 });
    }

    // Desativar 2FA
    await sql`DELETE FROM two_factor_auth WHERE user_id = ${id}`;

    // Registrar ação e enviar o evento para o Discord.
    await recordAuditLog({
      userId: admin.isTeamMember ? null : admin.userId,
      action: "ADMIN_DISABLE_2FA",
      entityType: "user",
      entityId: id,
      newValue: { targetUser: user[0].email, adminName: admin.name },
      metadata: { adminId: admin.userId, adminEmail: admin.email },
    });

    return NextResponse.json({ 
      success: true, 
      message: `2FA desativado para ${user[0].name || user[0].email}` 
    });
  } catch (error) {
    console.error("[Admin] Erro ao desativar 2FA:", error);
    return NextResponse.json({ error: "Erro interno" }, { status: 500 });
  }
}

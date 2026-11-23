import type { APIRoute } from "astro";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { auditEvents, account, passwordChangeState, user } from "../../../db/schema";
import { getAuth } from "../../../lib/auth";
import { getDatabase } from "../../../lib/database";
import { sameOriginJson, verifyCsrf } from "../../../lib/security";

export const POST: APIRoute = async ({ request }) => {
  if (!sameOriginJson(request) || !verifyCsrf(request)) return Response.json({ error: "Request rejected." }, { status: 403 });
  try {
    const auth = await getAuth();
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) return Response.json({ error: "Sign in required." }, { status: 401 });
    if (session.user.role !== "admin") return Response.json({ error: "Forbidden." }, { status: 403 });
    if (!session.user.mustChangePassword) return Response.json({ error: "No required password change is pending." }, { status: 409 });

    const db = await getDatabase();
    const [state] = await db.select().from(passwordChangeState).where(eq(passwordChangeState.userId, session.user.id)).limit(1);
    const [credential] = await db.select({ updatedAt: account.updatedAt }).from(account)
      .where(and(eq(account.userId, session.user.id), eq(account.providerId, "credential"))).limit(1);
    if (!state || !credential?.updatedAt || credential.updatedAt.getTime() <= state.passwordSetAt.getTime()) {
      return Response.json({ error: "Change the temporary password before continuing." }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }

    await db.transaction(async (tx) => {
      const updated = await tx.update(user).set({ mustChangePassword: false, updatedAt: new Date() })
        .where(and(eq(user.id, session.user.id), eq(user.role, "admin"), eq(user.mustChangePassword, true)))
        .returning({ id: user.id });
      if (!updated.length) throw new Error("Password change already completed.");
      await tx.delete(passwordChangeState).where(eq(passwordChangeState.userId, session.user.id));
      await tx.insert(auditEvents).values({
        id: randomUUID(), actorId: session.user.id, action: "admin.password_changed",
        entityType: "user", entityId: session.user.id, metadata: {},
      });
    });
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "Could not confirm the password change. Sign in again and retry." }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
};

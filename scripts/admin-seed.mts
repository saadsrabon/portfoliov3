// Create the portfolio's single admin account from the command line, or recover it.
//
//   pnpm admin:seed                    create the admin (or report that it exists)
//   pnpm admin:seed --reset-password   set a new password and sign out every session
//   pnpm admin:seed --reset-2fa        remove the authenticator so it can be enrolled again
//
// Reads ADMIN_EMAIL (required), ADMIN_NAME (optional) and ADMIN_PASSWORD (optional: you are
// prompted without echo when it is unset). Uses DATABASE_URL when set, otherwise the local
// PGlite database under .local/portfolio-db. The schema migration is applied first.
// PGlite allows one process at a time: stop `pnpm dev` before running this against it.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { and, eq } from "drizzle-orm";
import { hashPassword } from "better-auth/crypto";
import { z } from "zod";
import { account, auditEvents, posts, session, twoFactor, user } from "../src/db/schema";
import { closeDatabaseForTests as closeDatabase, getDatabase } from "../src/lib/database";
import { initialDrafts } from "../src/lib/initial-drafts";

const usage = `Usage: pnpm admin:seed [--reset-password] [--reset-2fa]

Environment:
  ADMIN_EMAIL      admin email address (required)
  ADMIN_NAME       display name for a new admin (default "Admin")
  ADMIN_PASSWORD   12-128 characters; prompted for when unset
  DATABASE_URL     PostgreSQL URL; the local PGlite database is used when unset`;

const flags = new Set(process.argv.slice(2));
if (flags.has("--help") || flags.has("-h")) { console.log(usage); process.exit(0); }
for (const flag of flags) {
  if (flag !== "--reset-password" && flag !== "--reset-2fa") fail(`Unknown option ${flag}.\n\n${usage}`);
}
const resetPassword = flags.has("--reset-password");
const resetTwoFactor = flags.has("--reset-2fa");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const emailResult = z.email().max(254).safeParse((process.env.ADMIN_EMAIL ?? "").trim());
if (!emailResult.success) fail(`Set ADMIN_EMAIL to the admin's email address.\n\n${usage}`);
const email = emailResult.data.toLowerCase();
const name = (process.env.ADMIN_NAME ?? "").trim() || "Admin";
if (name.length < 2 || name.length > 100) fail("ADMIN_NAME must be 2 to 100 characters.");

function checkPassword(password: string) {
  if (password.length < 12 || password.length > 128) fail("The password must be 12 to 128 characters.");
  return password;
}

async function promptHidden(question: string) {
  let muted = false;
  const output = new Writable({ write(chunk, _encoding, callback) { if (!muted) process.stdout.write(chunk); callback(); } });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  const answer = await new Promise<string>((resolve) => { rl.question(question, resolve); muted = true; });
  rl.close();
  process.stdout.write("\n");
  return answer;
}

async function readPassword() {
  if (process.env.ADMIN_PASSWORD) return checkPassword(process.env.ADMIN_PASSWORD);
  if (!process.stdin.isTTY) fail("Set ADMIN_PASSWORD, or run this in an interactive terminal to be prompted.");
  const first = checkPassword(await promptHidden("New admin password: "));
  const second = await promptHidden("Repeat the password: ");
  if (first !== second) fail("The passwords did not match.");
  return first;
}

const db = await getDatabase();
try {
  const [existingAdmin] = await db.select().from(user).where(eq(user.role, "admin")).limit(1);

  if (!existingAdmin) {
    const passwordHash = await hashPassword(await readPassword());
    const created = await db.transaction(async (tx) => {
      const [sameEmail] = await tx.select().from(user).where(eq(user.email, email)).limit(1);
      const id = sameEmail?.id ?? randomUUID();
      if (sameEmail) {
        await tx.update(user).set({ role: "admin", emailVerified: true, banned: false, banReason: null, banExpires: null, updatedAt: new Date() }).where(eq(user.id, id));
        await tx.delete(account).where(and(eq(account.userId, id), eq(account.providerId, "credential")));
        await tx.delete(session).where(eq(session.userId, id));
      } else {
        await tx.insert(user).values({ id, email, name, emailVerified: true, role: "admin" });
      }
      await tx.insert(account).values({ id: randomUUID(), accountId: id, providerId: "credential", userId: id, password: passwordHash });
      await tx.insert(auditEvents).values({ id: randomUUID(), actorId: id, action: "admin.provisioned", entityType: "user", entityId: id, metadata: { via: "cli" } });
      await tx.insert(posts).values(initialDrafts.map((draft) => ({ ...draft, id: randomUUID(), status: "draft" as const, authorId: id, publishedAt: null }))).onConflictDoNothing({ target: posts.slug });
      return { promoted: Boolean(sameEmail) };
    });
    console.log(`${created.promoted ? "Promoted" : "Created"} admin ${email}.`);
    console.log("Sign in at /admin/login/ and set up an authenticator before using the dashboard.");
  } else {
    if (existingAdmin.email !== email) {
      fail(`An admin already exists with a different email (${existingAdmin.email}). This site allows one admin; set ADMIN_EMAIL to that address to reset it.`);
    }
    if (!resetPassword && !resetTwoFactor) {
      console.log(`Admin ${email} already exists. Nothing changed.`);
      console.log("Use --reset-password or --reset-2fa to recover access.");
    } else {
      const passwordHash = resetPassword ? await hashPassword(await readPassword()) : undefined;
      await db.transaction(async (tx) => {
        const id = existingAdmin.id;
        if (passwordHash) {
          await tx.delete(account).where(and(eq(account.userId, id), eq(account.providerId, "credential")));
          await tx.insert(account).values({ id: randomUUID(), accountId: id, providerId: "credential", userId: id, password: passwordHash });
          await tx.insert(auditEvents).values({ id: randomUUID(), actorId: id, action: "admin.password_reset", entityType: "user", entityId: id, metadata: { via: "cli" } });
        }
        if (resetTwoFactor) {
          await tx.delete(twoFactor).where(eq(twoFactor.userId, id));
          await tx.insert(auditEvents).values({ id: randomUUID(), actorId: id, action: "admin.2fa_reset", entityType: "user", entityId: id, metadata: { via: "cli" } });
        }
        await tx.update(user).set({
          banned: false, banReason: null, banExpires: null, updatedAt: new Date(),
          ...(resetTwoFactor ? { twoFactorEnabled: false } : {}),
        }).where(eq(user.id, id));
        await tx.delete(session).where(eq(session.userId, id));
      });
      if (resetPassword) console.log(`Password reset for ${email}.`);
      if (resetTwoFactor) console.log(`Authenticator removed for ${email}. Enroll a new one at /admin/mfa/ after signing in.`);
      console.log("All existing sessions were signed out.");
    }
  }
} finally {
  await closeDatabase();
}

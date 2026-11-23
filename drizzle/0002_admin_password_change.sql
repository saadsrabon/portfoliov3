ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "mustChangePassword" boolean NOT NULL DEFAULT false;
ALTER TABLE "bootstrap_claim" DROP CONSTRAINT IF EXISTS "bootstrap_claim_id_check";
ALTER TABLE "bootstrap_claim" ADD CONSTRAINT "bootstrap_claim_id_check" CHECK ("id" = 'owner' OR "id" LIKE 'owner-capability:%');
CREATE TABLE IF NOT EXISTS "admin_password_change_state" (
  "user_id" text PRIMARY KEY REFERENCES "user"("id") ON DELETE CASCADE,
  "password_set_at" timestamptz NOT NULL
);

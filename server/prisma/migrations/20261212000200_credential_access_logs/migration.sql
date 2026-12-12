-- The CredentialAccessLog model has been in schema.prisma since it was added, but no migration created its table.
-- An install that made it another way (prisma db push) already has it: each step leaves what exists as it is.

-- CreateTable
CREATE TABLE IF NOT EXISTS "credential_access_logs" (
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "ipAddress" TEXT,
    "success" BOOLEAN NOT NULL DEFAULT true,
    "errorMessage" TEXT,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "credential_access_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "credential_access_logs_connectionId_timestamp_idx" ON "credential_access_logs"("connectionId", "timestamp");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "credential_access_logs_userId_timestamp_idx" ON "credential_access_logs"("userId", "timestamp");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'credential_access_logs_connectionId_fkey') THEN
    ALTER TABLE "credential_access_logs" ADD CONSTRAINT "credential_access_logs_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'credential_access_logs_userId_fkey') THEN
    ALTER TABLE "credential_access_logs" ADD CONSTRAINT "credential_access_logs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

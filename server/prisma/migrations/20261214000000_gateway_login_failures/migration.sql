-- Refused logins at the database gateway, for the failed-login monitor

-- CreateTable
CREATE TABLE "db_gateway_login_failures" (
    "id" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "username" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "clientIp" TEXT NOT NULL,
    "accessId" TEXT,
    "connectionId" TEXT,
    "userId" TEXT,

    CONSTRAINT "db_gateway_login_failures_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "db_gateway_login_failures_connectionId_at_idx" ON "db_gateway_login_failures"("connectionId", "at");

-- CreateIndex
CREATE INDEX "db_gateway_login_failures_at_idx" ON "db_gateway_login_failures"("at");

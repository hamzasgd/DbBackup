-- AI access (MCP) per DB access, and how each session came in; see schema.prisma
ALTER TABLE "db_access" ADD COLUMN "mcpEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "db_access" ADD COLUMN "mcpKeyHash" TEXT;
ALTER TABLE "db_access" ADD COLUMN "mcpKeyPrefix" TEXT;
ALTER TABLE "db_access" ADD COLUMN "mcpOnly" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "db_access" ADD COLUMN "mcpRowLimit" INTEGER NOT NULL DEFAULT 500;
CREATE UNIQUE INDEX "db_access_mcpKeyHash_key" ON "db_access"("mcpKeyHash");
ALTER TABLE "db_access_sessions" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'GATEWAY';

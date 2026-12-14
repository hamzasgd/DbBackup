-- What an AI (MCP) session of an access may not read in full; see schema.prisma and mcp-mask.ts
ALTER TABLE "db_access" ADD COLUMN "mcpColumnRules" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "db_access" ADD COLUMN "mcpMaskPatterns" BOOLEAN NOT NULL DEFAULT false;

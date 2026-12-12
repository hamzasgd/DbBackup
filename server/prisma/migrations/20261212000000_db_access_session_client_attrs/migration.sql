-- Everything a client sent about itself when it logged in to the gateway; see schema.prisma
ALTER TABLE "db_access_sessions" ADD COLUMN "clientAttrs" JSONB;

-- How the database answered each statement logged by the gateway; see schema.prisma
ALTER TABLE "db_access_queries" ADD COLUMN "status" TEXT;
ALTER TABLE "db_access_queries" ADD COLUMN "errorCode" INTEGER;
ALTER TABLE "db_access_queries" ADD COLUMN "error" TEXT;

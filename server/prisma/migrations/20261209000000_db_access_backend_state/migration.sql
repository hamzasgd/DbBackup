-- What the database user behind an access may do now, and the events DbBackup turned off with it; see schema.prisma
ALTER TABLE "db_access" ADD COLUMN "backendState" TEXT;
ALTER TABLE "db_access" ADD COLUMN "pausedEvents" TEXT[] DEFAULT ARRAY[]::TEXT[];

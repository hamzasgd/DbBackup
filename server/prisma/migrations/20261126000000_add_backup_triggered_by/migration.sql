-- Who asked for a backup (null = the account owner); see schema.prisma
ALTER TABLE "backups" ADD COLUMN "triggeredBy" TEXT;

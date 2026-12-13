import { Router } from 'express';
import { authenticate } from '../middleware/auth.middleware';
import { prisma } from '../config/database';
import { AuthRequest } from '../middleware/auth.middleware';
import { Response, NextFunction } from 'express';

/** "a, b,,c" → ['a', 'b', 'c'], capped so a long query string cannot become a huge IN list */
const list = (value: string) => value.split(',').map((v) => v.trim()).filter(Boolean).slice(0, 100);

const router = Router();
router.use(authenticate);

router.get('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { page = '1', limit = '50', action, resource, from, to } = req.query as Record<string, string>;
    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const parsedLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    const skip = (parsedPage - 1) * parsedLimit;

    const createdAt: Record<string, Date> = {};
    if (from) createdAt.gte = new Date(from);
    if (to) createdAt.lte = new Date(to);

    const where = {
      userId: req.user!.userId,
      // Either filter may be one value or a comma-separated list ("BACKUP_FAILED,RESTORE_FAILED")
      ...(action ? { action: { in: list(action) } } : {}),
      ...(resource ? { resource: { in: list(resource) } } : {}),
      ...(Object.keys(createdAt).length ? { createdAt } : {}),
    };

    const [logs, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: parsedLimit,
      }),
      prisma.auditLog.count({ where }),
    ]);

    res.json({ success: true, data: { logs, total } });
  } catch (err) { next(err); }
});

export default router;

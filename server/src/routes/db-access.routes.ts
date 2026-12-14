import { Router } from 'express';
import { authenticate } from '../middleware/auth.middleware';
import { validate } from '../middleware/validate.middleware';
import { dbAccessCreateSchema, dbAccessMcpSchema, dbAccessUpdateSchema } from '../middleware/validation.schemas';
import {
  closeAccessSession, createAccess, deleteAccess, gatewayCa, gatewayStatus, listAccess, listAccessColumns, listAccessSessions,
  listAccessTables,
  listSessionQueries, resetAccessPassword, setAccessMcp, updateAccess,
} from '../controllers/db-access.controller';

const router = Router();
router.use(authenticate);
router.get('/status', gatewayStatus);
router.get('/status/ca', gatewayCa);
router.get('/tables', listAccessTables);
router.get('/', listAccess);
router.post('/', validate(dbAccessCreateSchema), createAccess);
router.patch('/:id', validate(dbAccessUpdateSchema), updateAccess);
router.post('/:id/password', resetAccessPassword);
router.post('/:id/mcp', validate(dbAccessMcpSchema), setAccessMcp);
router.get('/:id/columns', listAccessColumns);
router.delete('/:id', deleteAccess);
router.get('/:id/sessions', listAccessSessions);
router.get('/sessions/:sessionId/queries', listSessionQueries);
router.post('/sessions/:sessionId/close', closeAccessSession);

export default router;

import { Router } from 'express';
import { getDoctorDocument } from '../controllers/doctorDocuments.controller';
import { authenticate, authorize } from '../middleware/auth';

const router = Router();

router.get('/:doctorId/:kind', authenticate, authorize('admin', 'doctor'), getDoctorDocument);

export default router;

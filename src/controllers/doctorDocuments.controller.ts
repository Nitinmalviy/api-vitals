import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { Response } from 'express';
import type { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { Types } from 'mongoose';
import { S3_BUCKET, s3Client } from '../config/s3';
import { Admin } from '../models/Admin';
import { Doctor } from '../models/Doctor';
import { DOCTOR_DOCUMENTS, isDoctorDocumentKind } from '../services/doctorDocuments';
import type { AuthRequest } from '../types';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '../utils/AppError';
import { logger } from '../utils/logger';

/** Types a browser may show directly. Anything else is only offered as a download. */
const VIEWABLE = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif']);

/** Only the doctor themself, or an admin who reviews KYC, may open these. */
async function assertMayView(user: NonNullable<AuthRequest['user']>, doctorId: string): Promise<void> {
  if (user.role === 'doctor' && user.id === doctorId) return;
  if (user.role === 'admin') {
    // Looked up each time, so a removed admin loses access at once.
    const admin = await Admin.findById(user.id).select('role').lean();
    if (admin && admin.role !== 'FRONT_DESK') return;
  }
  throw new ForbiddenError('You are not allowed to view this document');
}

/**
 * GET /api/v1/doctor-documents/:doctorId/:kind   (kind: degree | license | identity)
 * Streams the file from the private bucket. No S3 link is ever given out.
 */
export const getDoctorDocument = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user) throw new UnauthorizedError();
  const { doctorId, kind } = req.params;
  // Checked before anything is looked up, so outsiders cannot probe which doctors exist.
  await assertMayView(req.user, doctorId);
  if (!Types.ObjectId.isValid(doctorId) || !isDoctorDocumentKind(kind)) throw new NotFoundError('Document');

  const doctor = await Doctor.findById(doctorId)
    .select('degreeDetails.documentUrl licenseDetails.documentUrl identityProofUrl')
    .lean();
  const key = doctor ? DOCTOR_DOCUMENTS[kind](doctor) : undefined;
  // Full URLs are files from before private storage; they are not in this bucket.
  if (!key || /^https?:/i.test(key) || !s3Client) throw new NotFoundError('Document');

  let file;
  try {
    file = await s3Client.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }));
  } catch (err) {
    logger.error({ err, doctorId, kind }, 'Could not read doctor document');
    throw new NotFoundError('Document');
  }

  logger.info({ doctorId, kind, viewer: req.user.id, role: req.user.role }, 'Doctor document viewed');

  const viewable = VIEWABLE.has(file.ContentType ?? '');
  res.setHeader('Content-Type', viewable ? file.ContentType! : 'application/octet-stream');
  res.setHeader('Content-Disposition', viewable ? 'inline' : 'attachment');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (file.ContentLength !== undefined) res.setHeader('Content-Length', file.ContentLength);
  try {
    await pipeline(file.Body as Readable, res);
  } catch (err) {
    // Headers are already sent: the visitor closed the page, or S3 dropped the connection.
    logger.warn({ err, doctorId, kind }, 'Doctor document transfer stopped early');
    res.destroy();
  }
};

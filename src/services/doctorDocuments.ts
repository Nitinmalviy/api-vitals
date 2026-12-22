import type { IDoctor } from '../models/Doctor';

/** A doctor's private KYC documents, and the S3 key each one is stored under. */
export const DOCTOR_DOCUMENTS = {
  degree: (d: DoctorFiles) => d.degreeDetails?.documentUrl,
  license: (d: DoctorFiles) => d.licenseDetails?.documentUrl,
  identity: (d: DoctorFiles) => d.identityProofUrl,
} as const;

export type DoctorDocumentKind = keyof typeof DOCTOR_DOCUMENTS;
type DoctorFiles = Pick<Partial<IDoctor>, 'degreeDetails' | 'licenseDetails' | 'identityProofUrl'>;

export const isDoctorDocumentKind = (kind: string): kind is DoctorDocumentKind =>
  Object.prototype.hasOwnProperty.call(DOCTOR_DOCUMENTS, kind);

/**
 * Replaces the S3 keys in a doctor response with the address that serves each
 * document. That address checks who is signed in on every request, so (unlike a
 * presigned S3 link) it is useless to anyone it gets forwarded to.
 * Mutates and returns the same object.
 */
export function linkDoctorDocuments<T extends object>(doctor: T, doctorId: unknown): T {
  const d = doctor as DoctorFiles;
  const link = (kind: DoctorDocumentKind) => `/api/v1/doctor-documents/${String(doctorId)}/${kind}`;
  if (d.degreeDetails?.documentUrl) d.degreeDetails.documentUrl = link('degree');
  if (d.licenseDetails?.documentUrl) d.licenseDetails.documentUrl = link('license');
  if (d.identityProofUrl) d.identityProofUrl = link('identity');
  return doctor;
}

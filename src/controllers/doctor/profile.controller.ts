import type { Response } from 'express';
import { sanitizeSpecializations } from '../../utils/specializations';
import { signAccessToken, signRefreshToken } from '../../utils/jwt';
import { assertStrongPassword } from '../../utils/validation';
import { Doctor } from '../../models/Doctor';
import { Clinic } from '../../models/Clinic';
import type { AuthRequest } from '../../types';
import { BadRequestError, NotFoundError, UnauthorizedError } from '../../utils/AppError';
import { uploadBase64ToS3, deleteFromS3 } from '../../services/s3Upload';
import { signFields } from '../../services/presignedUrl';
import { sendEmail, infoEmailTemplate } from '../../services/email';
import { createNotification } from '../../services/notification';
import { logger } from '../../utils/logger';

/** S3-key fields to sign with presigned URLs in doctor responses */
const DOCTOR_URL_FIELDS = [
  'degreeDetails.documentUrl',
  'licenseDetails.documentUrl',
  'photoUrl',
];

/* ─────────────────────────────────────────────
   GET /api/v1/doctor/profile
   Returns full profile — KYC details + public profile + clinic
───────────────────────────────────────────── */
export const getProfile = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user) throw new UnauthorizedError();

  const doctor = await Doctor.findById(req.user.id)
    .populate('clinicId', 'name photoUrl isVerified')
    .lean()
    .exec();

  if (!doctor) throw new NotFoundError('Doctor not found');

  const data: Record<string, unknown> = {
    id: doctor._id,
    // Public profile
    name: doctor.name,
    email: doctor.email,
    phone: doctor.phone,
    specializations: doctor.specializations ?? [],
    gender: doctor.gender ?? null,
    workType: doctor.workType,
    clinic: doctor.clinicId ?? null,
    clinicAddress: doctor.clinicAddress ?? null,
    location: doctor.location ?? null,
    // KYC details
    kycStatus: doctor.kycStatus,
    adminRemarks: doctor.adminRemarks ?? null,
    isEmailVerified: doctor.isEmailVerified,
    degreeDetails: doctor.degreeDetails ?? null,
    licenseDetails: doctor.licenseDetails ?? null,
    createdAt: (doctor as { createdAt?: Date }).createdAt ?? null,
  };

  // Sign S3-key fields with presigned URLs
  await signFields(data, DOCTOR_URL_FIELDS);

  res.status(200).json({ success: true, data });
};

/* ─────────────────────────────────────────────
   PATCH /api/v1/doctor/profile
   Update editable public-profile fields
───────────────────────────────────────────── */
export const updateProfile = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user) throw new UnauthorizedError();

  const { name, phone, specializations, clinicName, photoFile, gender } = req.body ?? {};

  const doctor = await Doctor.findById(req.user.id).exec();
  if (!doctor) throw new NotFoundError('Doctor not found');

  if (name !== undefined) {
    if (!String(name).trim()) throw new BadRequestError('Name cannot be empty');
    doctor.name = String(name).trim();
  }
  if (phone !== undefined) {
    if (!String(phone).trim()) throw new BadRequestError('Phone cannot be empty');
    doctor.phone = String(phone).trim();
  }
  if (specializations !== undefined) {
    doctor.specializations = sanitizeSpecializations(specializations);
  }
  if (gender !== undefined) {
    if (gender !== null && gender !== 'FEMALE' && gender !== 'MALE' && gender !== 'OTHER') {
      throw new BadRequestError("gender must be 'FEMALE', 'MALE' or 'OTHER'");
    }
    doctor.gender = gender ?? undefined;
  }

  // ── Profile Photo ──
  if (photoFile) {
    const newKey = await uploadBase64ToS3(photoFile, 'profile');
    if (newKey) {
      if (doctor.photoUrl) await deleteFromS3(doctor.photoUrl);
      doctor.photoUrl = newKey;
    }
  }

  await doctor.save();

  // Update clinic name for own-clinic doctors
  if (clinicName !== undefined && doctor.workType === 'OWN_CLINIC' && doctor.clinicId) {
    await Clinic.findByIdAndUpdate(doctor.clinicId, { name: String(clinicName).trim() }).exec();
  }

  const updated = await Doctor.findById(doctor._id)
    .populate('clinicId', 'name photoUrl isVerified')
    .lean()
    .exec();

  const profileData: Record<string, unknown> = {
    id: updated!._id,
    name: updated!.name,
    email: updated!.email,
    phone: updated!.phone,
    specializations: updated!.specializations ?? [],
    gender: updated!.gender ?? null,
    workType: updated!.workType,
    clinic: updated!.clinicId ?? null,
    kycStatus: updated!.kycStatus,
    adminRemarks: updated!.adminRemarks ?? null,
    isEmailVerified: updated!.isEmailVerified,
    degreeDetails: updated!.degreeDetails ?? null,
    licenseDetails: updated!.licenseDetails ?? null,
  };

  await signFields(profileData, DOCTOR_URL_FIELDS);

  res.status(200).json({ success: true, message: 'Profile updated', data: profileData });
};

/* ─────────────────────────────────────────────
   PATCH /api/v1/doctor/profile/kyc
   Update KYC documents/details → resets KYC to
   PENDING so admin re-verifies the doctor.
───────────────────────────────────────────── */
export const updateKyc = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user) throw new UnauthorizedError();

  const {
    degreeName,
    university,
    passingYear,
    degreeFile, // base64 (optional — keep old doc if absent)
    licenseNumber,
    expiryDate,
    licenseFile, // base64 (optional)
    photoFile, // base64 (optional)
  } = req.body ?? {};

  const doctor = await Doctor.findById(req.user.id).exec();
  if (!doctor) throw new NotFoundError('Doctor not found');

  // ── Degree ──
  if (degreeName || university || passingYear || degreeFile) {
    const existingDoc = doctor.degreeDetails;
    let degreeUrl: string | undefined;
    if (degreeFile) {
      degreeUrl = await uploadBase64ToS3(degreeFile, 'doctor-kyc');
      // Delete the old file from S3 if a new one was uploaded
      if (degreeUrl && existingDoc?.documentUrl) await deleteFromS3(existingDoc.documentUrl);
    } else {
      degreeUrl = existingDoc?.documentUrl;
    }

    if (!degreeUrl) {
      throw new BadRequestError('Degree document is required');
    }

    doctor.degreeDetails = {
      degreeName: String(degreeName ?? existingDoc?.degreeName ?? '').trim(),
      university: String(university ?? existingDoc?.university ?? '').trim(),
      passingYear: Number(passingYear ?? existingDoc?.passingYear),
      documentUrl: degreeUrl,
    };
  }

  // ── License ──
  if (licenseNumber || expiryDate || licenseFile) {
    const existingLic = doctor.licenseDetails;
    let licenseUrl: string | undefined;
    if (licenseFile) {
      licenseUrl = await uploadBase64ToS3(licenseFile, 'doctor-kyc');
      if (licenseUrl && existingLic?.documentUrl) await deleteFromS3(existingLic.documentUrl);
    } else {
      licenseUrl = existingLic?.documentUrl;
    }

    if (!licenseUrl) {
      throw new BadRequestError('License document is required');
    }

    doctor.licenseDetails = {
      licenseNumber: String(licenseNumber ?? existingLic?.licenseNumber ?? '').trim(),
      expiryDate: expiryDate ? new Date(expiryDate) : (existingLic?.expiryDate as Date),
      documentUrl: licenseUrl,
    };
  }

  // ── Profile Photo ──
  if (photoFile) {
    const newKey = await uploadBase64ToS3(photoFile, 'profile');
    if (newKey) {
      if (doctor.photoUrl) await deleteFromS3(doctor.photoUrl);
      doctor.photoUrl = newKey;
    }
  }

  // Re-submit for verification
  doctor.kycStatus = 'PENDING';
  doctor.adminRemarks = undefined;
  await doctor.save();

  // ── Acknowledge submission: in-app notification + email ──
  await createNotification({
    userId: doctor._id,
    role: 'doctor',
    type: 'KYC_SUBMITTED',
    title: 'KYC Details Received',
    message: 'We have received your KYC details. Our admin team will review them shortly and notify you once approved.',
  });

  const tpl = infoEmailTemplate({
    heading: 'We received your KYC details',
    body: `Hi ${doctor.name}, thanks for submitting your KYC documents. Our admin team will review them and you'll be notified once your profile is approved.`,
    accent: 'amber',
    note: 'You can track your verification status anytime from your doctor dashboard.',
  });

  try {
    await sendEmail({ to: doctor.email, subject: 'We received your VitalsCare KYC details', text: tpl.text, html: tpl.html });
  } catch (err) {
    logger.error({ err, email: doctor.email }, 'Failed to send KYC submission email');
  }

  const updated = await Doctor.findById(doctor._id)
    .populate('clinicId', 'name photoUrl isVerified')
    .lean()
    .exec();

  const kycData: Record<string, unknown> = {
    id: updated!._id,
    name: updated!.name,
    email: updated!.email,
    phone: updated!.phone,
    specializations: updated!.specializations ?? [],
    gender: updated!.gender ?? null,
    workType: updated!.workType,
    clinic: updated!.clinicId ?? null,
    kycStatus: updated!.kycStatus,
    adminRemarks: updated!.adminRemarks ?? null,
    isEmailVerified: updated!.isEmailVerified,
    degreeDetails: updated!.degreeDetails ?? null,
    licenseDetails: updated!.licenseDetails ?? null,
  };

  await signFields(kycData, DOCTOR_URL_FIELDS);

  res.status(200).json({
    success: true,
    message: 'KYC details updated. Your profile has been re-submitted for verification.',
    data: kycData,
  });
};

/* ─────────────────────────────────────────────
   PATCH /api/v1/doctor/profile/clinic-address
   Set the clinic's structured address + geo point
   (used for nearby-doctor search).
───────────────────────────────────────────── */
export const updateClinicAddress = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user) throw new UnauthorizedError();

  const { line1, city, state, country, zip, lat, lng } = req.body ?? {};

  const latN = lat != null ? Number(lat) : undefined;
  const lngN = lng != null ? Number(lng) : undefined;
  if (latN !== undefined && (Number.isNaN(latN) || latN < -90 || latN > 90)) throw new BadRequestError('Invalid latitude');
  if (lngN !== undefined && (Number.isNaN(lngN) || lngN < -180 || lngN > 180)) throw new BadRequestError('Invalid longitude');

  const doctor = await Doctor.findById(req.user.id).exec();
  if (!doctor) throw new NotFoundError('Doctor not found');

  doctor.clinicAddress = {
    line1: line1 ? String(line1).trim() : undefined,
    city: city ? String(city).trim() : undefined,
    state: state ? String(state).trim() : undefined,
    country: country ? String(country).trim() : undefined,
    zip: zip ? String(zip).trim() : undefined,
  };

  if (latN !== undefined && lngN !== undefined) {
    doctor.location = { type: 'Point', coordinates: [lngN, latN] };
  }

  await doctor.save();

  res.status(200).json({
    success: true,
    message: 'Clinic address updated',
    data: { clinicAddress: doctor.clinicAddress, location: doctor.location ?? null },
  });
};

/* ─────────────────────────────────────────────
   POST /api/v1/doctor/profile/photo
   Upload / replace a doctor's profile photo.
───────────────────────────────────────────── */
export const uploadProfilePhoto = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user) throw new UnauthorizedError();

  const { photo } = req.body ?? {}; // base64 data-URI
  if (!photo) throw new BadRequestError('photo (base64) is required');

  const doctor = await Doctor.findById(req.user.id).exec();
  if (!doctor) throw new NotFoundError('Doctor not found');

  const newKey = await uploadBase64ToS3(photo, 'profile');
  if (!newKey) throw new BadRequestError('Photo upload failed — check file type and size');

  // Delete old photo if it exists
  if (doctor.photoUrl) await deleteFromS3(doctor.photoUrl);

  doctor.photoUrl = newKey;
  await doctor.save();

  const { getPresignedUrl } = await import('../../services/presignedUrl');
  const signedUrl = await getPresignedUrl(newKey);

  res.status(200).json({
    success: true,
    message: 'Profile photo updated',
    data: { photoUrl: signedUrl },
  });
};

/* PUT /api/v1/doctor/profile/password  { currentPassword, newPassword } */
export const changeDoctorPassword = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user) throw new UnauthorizedError();
  const { currentPassword, newPassword } = req.body ?? {};
  if (!currentPassword || !newPassword) throw new BadRequestError('Both current and new password are required');
  assertStrongPassword(newPassword);
  if (String(currentPassword) === String(newPassword)) {
    throw new BadRequestError('New password must be different from the current one');
  }

  const doctor = await Doctor.findById(req.user.id).select('+password');
  if (!doctor) throw new NotFoundError('Doctor');
  if (!(await doctor.comparePassword(String(currentPassword)))) {
    throw new BadRequestError('Current password is incorrect');
  }

  doctor.password = String(newPassword);
  // Sign out every other device; this one gets fresh tokens below.
  doctor.sessionVersion = (doctor.sessionVersion ?? 0) + 1;
  await doctor.save();

  const payload = { id: String(doctor._id), role: 'doctor' as const, sv: doctor.sessionVersion };
  res.status(200).json({
    success: true,
    message: 'Password changed. You have been signed out on other devices.',
    data: { tokens: { accessToken: signAccessToken(payload), refreshToken: signRefreshToken(payload) } },
  });
};

import type { Request, Response } from 'express';
import { Doctor } from '../../models/Doctor';
import { signFields, signFieldsArray } from '../../services/presignedUrl';
import { linkDoctorDocuments } from '../../services/doctorDocuments';


/**
 * GET /api/v1/admin/kyc/pending
 * Fetch all doctors with pending KYC
 */
export const getPendingKYC = async (req: Request, res: Response): Promise<void> => {
  try {
    const doctors = await Doctor.find({ kycStatus: 'PENDING' })
      .select('-password')
      .sort({ createdAt: -1 })
      .lean();

    doctors.forEach((d) => linkDoctorDocuments(d, d._id));
    await signFieldsArray(doctors, ['photoUrl']);

    res.status(200).json({ success: true, data: { doctors } });
  } catch (error) {
    req.log.error(error, 'Error fetching pending KYC');
    res.status(500).json({ success: false, message: 'Failed to fetch pending KYC' });
  }
};

/**
 * POST /api/v1/admin/kyc/:id/approve
 */
export const approveKYC = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    // A removed (test/deactivated) account stays removed.
    const doctor = await Doctor.findOneAndUpdate(
      { _id: id, removedAt: null },
      { kycStatus: 'APPROVED', isVerified: true },
      { new: true }
    ).select('-password').lean();

    if (!doctor) {
      res.status(404).json({ success: false, message: 'Doctor not found' });
      return;
    }

    linkDoctorDocuments(doctor, doctor._id);
    await signFields(doctor, ['photoUrl']);
    res.status(200).json({ success: true, message: 'KYC Approved successfully', data: { doctor } });
  } catch (error) {
    req.log.error(error, 'Error approving KYC');
    res.status(500).json({ success: false, message: 'Failed to approve KYC' });
  }
};

/**
 * POST /api/v1/admin/kyc/:id/reject
 */
export const rejectKYC = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const doctor = await Doctor.findByIdAndUpdate(
      id,
      { kycStatus: 'REJECTED', isVerified: false },
      { new: true }
    ).select('-password').lean();

    if (!doctor) {
      res.status(404).json({ success: false, message: 'Doctor not found' });
      return;
    }

    linkDoctorDocuments(doctor, doctor._id);
    await signFields(doctor, ['photoUrl']);
    res.status(200).json({ success: true, message: 'KYC Rejected successfully', data: { doctor } });
  } catch (error) {
    req.log.error(error, 'Error rejecting KYC');
    res.status(500).json({ success: false, message: 'Failed to reject KYC' });
  }
};

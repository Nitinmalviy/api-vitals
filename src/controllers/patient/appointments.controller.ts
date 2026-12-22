import type { Response } from 'express';
import PDFDocument from 'pdfkit';
import { Appointment, isSlotTaken } from '../../models/Appointment';
import { Doctor } from '../../models/Doctor';
import { Patient } from '../../models/Patient';
import type { AuthRequest } from '../../types';
import { BadRequestError, NotFoundError, UnauthorizedError } from '../../utils/AppError';
import { createNotification } from '../../services/notification';
import { sendEmail, appointmentEmailTemplate, infoEmailTemplate } from '../../services/email';
import { logger } from '../../utils/logger';
import { COMPANY } from '../../config/company';
import { effectiveAvailability, freeSlots } from '../../utils/availability';
import { refundCancelledAppointment, toRupees } from '../../services/wallet';

/* POST /api/v1/patient/appointments */
export const createAppointment = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user) throw new UnauthorizedError();

  const { doctorId, type, planName, price, date, timeSlot, notes } = req.body ?? {};

  if (!doctorId || !date || !timeSlot) {
    throw new BadRequestError('doctorId, date, and timeSlot are required');
  }
  const apptType = type === 'CHECKUP' ? 'CHECKUP' : 'CONSULTATION';

  const doctor = await Doctor.findOne({ _id: doctorId, kycStatus: 'APPROVED' }).lean();
  if (!doctor) throw new NotFoundError('Doctor not available');

  // Only slots the doctor actually offers, not in the past.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new BadRequestError('date must be YYYY-MM-DD');
  const offered = freeSlots(effectiveAvailability(doctor.availability), String(date), []);
  if (!offered.includes(String(timeSlot))) {
    throw new BadRequestError('This doctor is not available at that time. Please pick another slot.');
  }

  // Prevent double-booking the same doctor slot
  const clash = await Appointment.findOne({
    doctorId,
    date,
    timeSlot,
    status: 'BOOKED',
  }).lean();
  if (clash) throw new BadRequestError('This time slot is already booked. Please pick another.');

  let appointment;
  try {
    appointment = await Appointment.create({
      patientId: req.user.id,
      doctorId,
      type: apptType,
      planName: planName || undefined,
      // A consultation always costs the doctor's own fee — never a client-sent
      // price, which the wallet/Razorpay payment would otherwise charge as-is.
      price:
        apptType === 'CONSULTATION'
          ? doctor.consultationFee ?? undefined
          : price != null && Number.isFinite(Number(price)) && Number(price) > 0
            ? Number(price)
            : undefined,
      date,
      timeSlot,
      notes: notes || undefined,
      status: 'BOOKED',
    });
  } catch (err) {
    // Someone (app or clinic desk) took the slot between the check above and this write.
    if (isSlotTaken(err)) throw new BadRequestError('This time slot was just booked. Please pick another.');
    throw err;
  }

  // Notify the doctor in-app
  await createNotification({
    userId: doctorId,
    role: 'doctor',
    type: 'GENERAL',
    title: 'New Appointment Booked',
    message: `${apptType === 'CHECKUP' ? planName ?? 'Health checkup' : 'Consultation'} booked for ${date} at ${timeSlot}.`,
  });

  // Confirm to the patient in-app + email both parties (all non-fatal)
  const bookingId = `VC-${String(appointment._id).slice(-8).toUpperCase()}`;
  const amount = appointment.price ?? (doctor as any).consultationFee ?? 500;
  const doctorName = doctor.name ?? 'Doctor';
  try {
    const patient = await Patient.findById(req.user.id).select('name email').lean();
    const patientName = patient?.name ?? 'Patient';

    await createNotification({
      userId: req.user.id,
      role: 'patient',
      type: 'GENERAL',
      title: 'Appointment Confirmed',
      message: `Your consultation with ${doctorName} is confirmed for ${date} at ${timeSlot}.`,
    });

    if (patient?.email) {
      const t = appointmentEmailTemplate({ audience: 'patient', doctorName, patientName, date, timeSlot, amount, bookingId });
      await sendEmail({ to: patient.email, subject: t.subject, text: t.text, html: t.html });
    }
    if ((doctor as any).email) {
      const t = appointmentEmailTemplate({ audience: 'doctor', doctorName, patientName, date, timeSlot, amount, bookingId });
      await sendEmail({ to: (doctor as any).email, subject: t.subject, text: t.text, html: t.html });
    }
  } catch (err) {
    logger.error({ err, appointmentId: String(appointment._id) }, 'Booking confirmation email/notification failed');
  }

  res.status(201).json({
    success: true,
    message: 'Appointment booked successfully',
    data: {
      id: appointment._id,
      date,
      timeSlot,
      status: appointment.status,
      price: appointment.price ?? null,
      paymentStatus: appointment.paymentStatus,
    },
  });
};

/* GET /api/v1/patient/appointments */
export const getMyAppointments = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user) throw new UnauthorizedError();

  const appointments = await Appointment.find({ patientId: req.user.id })
    .populate('doctorId', 'name specializations')
    .sort({ createdAt: -1 })
    .lean();

  res.status(200).json({ success: true, data: { appointments } });
};

/* GET /api/v1/patient/appointments/booked-slots?doctorId=&date= */
export const getBookedSlots = async (req: AuthRequest, res: Response): Promise<void> => {
  const { doctorId, date } = req.query;
  if (!doctorId || !date) throw new BadRequestError('doctorId and date are required');

  const booked = await Appointment.find({ doctorId, date, status: 'BOOKED' })
    .select('timeSlot')
    .lean();

  res.status(200).json({ success: true, data: { slots: booked.map((b) => b.timeSlot) } });
};

/* GET /api/v1/patient/appointments/:id */
export const getAppointmentDetails = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user) throw new UnauthorizedError();
  const { id } = req.params;

  const appointment = await Appointment.findOne({ _id: id, patientId: req.user.id })
    .populate('doctorId', 'name specializations about clinicAddress')
    .lean();
  if (!appointment) throw new NotFoundError('Appointment not found');

  res.status(200).json({ success: true, data: { appointment } });
};

/* PATCH /api/v1/patient/appointments/:id/cancel */
export const cancelAppointment = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user) throw new UnauthorizedError();
  const { id } = req.params;

  const appointment = await Appointment.findOne({ _id: id, patientId: req.user.id });
  if (!appointment) throw new NotFoundError('Appointment not found');
  if (appointment.status !== 'BOOKED') throw new BadRequestError('Only upcoming appointments can be cancelled');

  appointment.status = 'CANCELLED';
  await appointment.save();

  // Notify doctor
  await createNotification({
    userId: appointment.doctorId.toString(),
    role: 'doctor',
    type: 'GENERAL',
    title: 'Appointment Cancelled',
    message: `Appointment for ${appointment.date} at ${appointment.timeSlot} was cancelled.`,
  });

  // Paid bookings are refunded to the VitalsCare wallet instantly. Unpaid ones
  // have nothing to refund — the old copy promised a refund either way.
  let refundedPaise = 0;
  let refundFailed = false;
  try {
    refundedPaise = await refundCancelledAppointment(String(appointment._id));
  } catch (err) {
    // Cancellation stands; the refund is idempotent and can be re-run safely.
    refundFailed = true;
    logger.error({ err, appointmentId: String(appointment._id) }, 'WALLET: refund failed — re-run refundCancelledAppointment');
  }
  const amount = toRupees(refundedPaise);
  const paidAtClinic = appointment.paymentStatus === 'PAID' && !!appointment.paymentMethod?.startsWith('CLINIC_');
  const refundLine = refundFailed
    ? 'Your refund is being processed and will reach your VitalsCare wallet shortly.'
    : refundedPaise > 0
      ? `₹${amount.toLocaleString('en-IN')} has been refunded to your VitalsCare wallet.`
      : paidAtClinic
        ? 'You paid at the clinic, so please settle the refund with the clinic.'
        : 'No payment was taken for this booking.';

  // Notify + email the patient (non-fatal)
  try {
    await createNotification({
      userId: req.user.id,
      role: 'patient',
      type: 'GENERAL',
      title: 'Booking Cancelled',
      message: `Your booking for ${appointment.date} at ${appointment.timeSlot} was cancelled. ${refundLine}`,
    });

    const patient = await Patient.findById(req.user.id).select('name email').lean();
    if (patient?.email) {
      const t = infoEmailTemplate({
        heading: refundedPaise > 0 ? 'Booking Cancelled — Refunded to Wallet' : 'Booking Cancelled',
        body: `Hi ${patient.name}, your booking for <strong>${appointment.date}</strong> at <strong>${appointment.timeSlot}</strong> has been cancelled.`,
        accent: 'amber',
        note: refundLine,
      });
      await sendEmail({ to: patient.email, subject: 'Your VitalsCare booking was cancelled', text: t.text, html: t.html });
    }
  } catch (err) {
    logger.error({ err, appointmentId: String(appointment._id) }, 'Cancellation refund email/notification failed');
  }

  res.status(200).json({
    success: true,
    message: 'Appointment cancelled successfully',
    data: { refundNote: refundLine, refundedAmount: amount },
  });
};

/** Builds a professional appointment invoice PDF and resolves to a Buffer. */
function buildAppointmentInvoicePdf(appointment: any, patientName: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50 });
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c as Buffer));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);


    // Header
    doc.fontSize(24).fillColor('#2563EB').text('VitalsCare', { align: 'right' });
    doc.fontSize(10).fillColor('#666666').text(COMPANY.legalName, { align: 'right' });
    // Only a real, configured GSTIN — this used to print a sample number.
    if (COMPANY.gstin) doc.text(`GSTIN: ${COMPANY.gstin}`, { align: 'right' });
    doc.moveDown(2);

    doc.fontSize(20).fillColor('#000000').text('INVOICE', { underline: true });
    doc.moveDown();

    doc.fontSize(12);
    doc.text(`Invoice Number: INV-${appointment._id.toString().substring(0, 8).toUpperCase()}`);
    doc.text(`Date: ${new Date().toLocaleDateString()}`);
    doc.moveDown();

    doc.text(`Billed To: ${patientName}`);
    const doctorName = (appointment.doctorId as any)?.name ?? 'Consultation';
    doc.text(`Doctor: ${doctorName}`);
    doc.text(`Booking Date: ${appointment.date} at ${appointment.timeSlot}`);
    doc.moveDown(2);

    const tableTop = doc.y;
    doc.font('Helvetica-Bold');
    doc.text('Description', 50, tableTop);
    doc.text('Amount (INR)', 400, tableTop, { width: 100, align: 'right' });
    doc.moveTo(50, tableTop + 15).lineTo(500, tableTop + 15).stroke();

    doc.font('Helvetica');
    const row1 = tableTop + 25;
    const desc = appointment.type === 'CHECKUP' ? appointment.planName ?? 'Health checkup' : 'Consultation Fee';
    const price = appointment.price ?? 500;

    const gstAmount = (price * 0.18).toFixed(2);
    const basePrice = (price - Number(gstAmount)).toFixed(2);

    doc.text(desc, 50, row1);
    doc.text(`Rs. ${basePrice}`, 400, row1, { width: 100, align: 'right' });

    const row2 = row1 + 20;
    doc.text('GST (18%)', 50, row2);
    doc.text(`Rs. ${gstAmount}`, 400, row2, { width: 100, align: 'right' });

    doc.moveTo(50, row2 + 20).lineTo(500, row2 + 20).stroke();

    const totalRow = row2 + 30;
    doc.font('Helvetica-Bold');
    doc.text('Total Amount', 50, totalRow);
    doc.text(`Rs. ${price.toFixed(2)}`, 400, totalRow, { width: 100, align: 'right' });

    doc.moveDown(6);
    doc.font('Helvetica');
    doc.text(`For ${COMPANY.legalName}`, { align: 'right' });
    doc.moveDown(2);
    doc.text('Authorized Signatory', { align: 'right' });

    doc.end();
  });
}

async function loadInvoiceAppointment(patientId: string, id: string) {
  const appointment = await Appointment.findOne({ _id: id, patientId })
    .populate('doctorId', 'name')
    .lean();
  if (!appointment) throw new NotFoundError('Appointment not found');
  if (appointment.status === 'CANCELLED') throw new BadRequestError('Cannot generate invoice for cancelled appointments');
  return appointment;
}

/* GET /api/v1/patient/appointments/:id/invoice */
export const downloadInvoice = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user) throw new UnauthorizedError();
  const appointment = await loadInvoiceAppointment(req.user.id, req.params.id);
  const patient = await Patient.findById(req.user.id).select('name').lean();

  const pdf = await buildAppointmentInvoicePdf(appointment, patient?.name ?? 'Patient');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename=invoice-${appointment._id}.pdf`);
  res.send(pdf);
};

/* POST /api/v1/patient/appointments/:id/invoice/email */
export const emailInvoice = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!req.user) throw new UnauthorizedError();
  const appointment = await loadInvoiceAppointment(req.user.id, req.params.id);
  const patient = await Patient.findById(req.user.id).select('name email').lean();
  if (!patient?.email) throw new BadRequestError('No email on file');

  const pdf = await buildAppointmentInvoicePdf(appointment, patient.name);
  const invoiceNo = `INV-${appointment._id.toString().substring(0, 8).toUpperCase()}`;
  const t = infoEmailTemplate({
    heading: 'Your Consultation Invoice',
    body: `Hi ${patient.name}, your invoice <strong>${invoiceNo}</strong> for the consultation on ${appointment.date} at ${appointment.timeSlot} is attached.`,
    accent: 'blue',
  });
  await sendEmail({
    to: patient.email,
    subject: `VitalsCare invoice ${invoiceNo}`,
    text: t.text,
    html: t.html,
    attachments: [{ filename: `invoice-${appointment._id}.pdf`, content: pdf, contentType: 'application/pdf' }],
  });
  res.status(200).json({ success: true, message: 'Invoice sent to your registered email' });
};

// Backend/src/controllers/donorAuthController.js
const Donor = require('../models/Donor');
const jwt = require('jsonwebtoken');
const { hashPassword, comparePassword } = require('../utils/hashPassword');
const { sendOtp, verifyOtp } = require('../services/smsService');
const generateToken = require('../utils/generateToken');
const generateResetCode = require('../utils/generateResetCode');
const { generateUniqueDonorShortId } = require('../utils/generateShortId'); 
const RESEND_COOLDOWN_SECONDS = 60;

exports.registerDonor = async (req, res, next) => {
  try {
    const { name, phone, fin, gender, bloodType, location, agreedToTerms } = req.body;

    const existing = await Donor.findOne({ $or: [{ phone: phone.trim() }, { fin: fin.trim() }] });
    if (existing) {
      // If the existing account was never verified or never had a PIN set, allow completing registration
      if (!existing.phoneVerified || !existing.pinHash) {
        if (name) existing.name = name.trim();
        if (gender) existing.gender = gender;
        if (bloodType) existing.bloodType = bloodType;
        if (fin) existing.fin = fin.trim();
        if (location) {
          if (Array.isArray(location.coordinates) && location.coordinates.length === 2) {
            existing.location = { type: 'Point', coordinates: location.coordinates };
          } else if (typeof location.lat === 'number' && typeof location.lng === 'number') {
            existing.location = { type: 'Point', coordinates: [location.lng, location.lat] };
          }
        }
        existing.agreedToTerms = agreedToTerms !== undefined ? agreedToTerms : true;
        existing.lastOtpSentAt = new Date();
        await existing.save();

        try {
          await sendOtp(existing.phone);
        } catch (err) {
          console.warn('[WARN] OTP SMS dispatch error:', err.message);
        }

        return res.status(200).json({
          success: true,
          message: 'Previous unverified registration found. An OTP has been sent to complete your verification.',
          donorId: existing._id.toString(),
          requiresVerification: true,
        });
      }

      if (existing.phone === phone.trim()) {
        return res.status(409).json({ success: false, error: 'Phone number already registered. Please log in with your PIN.' });
      }
      if (existing.fin === fin.trim()) {
        return res.status(409).json({ success: false, error: 'Fayda National ID is already registered.' });
      }
    }

    let coordinates = [38.7613, 9.0108];
    if (location) {
      if (Array.isArray(location.coordinates) && location.coordinates.length === 2) {
        coordinates = location.coordinates;
      } else if (typeof location.lat === 'number' && typeof location.lng === 'number') {
        coordinates = [location.lng, location.lat];
      }
    }

    const { code, expiresAt } = generateResetCode();
    const shortId = await generateUniqueDonorShortId();

    const donor = await Donor.create({
      name: (name || '').trim(),
      phone: phone.trim(),
      fin: fin.trim(),
      gender: gender || 'male',
      bloodType: bloodType || 'unknown',
      location: { type: 'Point', coordinates },
      agreedToTerms: agreedToTerms !== undefined ? agreedToTerms : true,
      phoneVerified: false,
      pinHash: null,
      shortId, // <-- ADD THIS LINE (req.body.shortId ignored)
      resetCode: code,
      resetCodeExpiresAt: expiresAt,
      lastOtpSentAt: new Date(),
    });

    try {
      await sendOtp(donor.phone);
    } catch (err) {
      console.warn('[WARN] OTP SMS dispatch error:', err.message);
    }

    return res.status(201).json({
      success: true,
      message: 'Registered. Enter the OTP sent to your phone to verify your account.',
      donorId: donor._id.toString(),
    });
  } catch (err) {
    next(err);
  }
};

exports.verifyDonorOtp = async (req, res, next) => {
  try {
    const { phone, code } = req.body;
    const isValid = await verifyOtp(phone.trim(), code.trim());
    if (!isValid) {
      return res.status(400).json({ success: false, error: 'Invalid or expired code.' });
    }

    await Donor.updateOne({ phone: phone.trim() }, { phoneVerified: true });

    return res.status(200).json({
      success: true,
      message: 'Phone verified. Set your PIN to continue.',
    });
  } catch (err) {
    next(err);
  }
};

exports.resendDonorOtp = async (req, res, next) => {
  try {
    const { phone } = req.body;
    if (!phone) {
      return res.status(400).json({ success: false, error: 'Phone number is required.' });
    }

    const donor = await Donor.findOne({ phone: phone.trim() });
    if (!donor) {
      return res.status(404).json({ success: false, error: 'Donor not found.' });
    }

    if (donor.phoneVerified) {
      return res.status(400).json({ success: false, error: 'Phone number is already verified.' });
    }

    const now = new Date();
    if (
      donor.lastOtpSentAt &&
      (now.getTime() - new Date(donor.lastOtpSentAt).getTime()) / 1000 < RESEND_COOLDOWN_SECONDS
    ) {
      return res.status(429).json({
        success: false,
        error: `Please wait ${RESEND_COOLDOWN_SECONDS} seconds before requesting a new OTP.`,
      });
    }

    donor.lastOtpSentAt = now;
    await donor.save();

    try {
      await sendOtp(donor.phone);
    } catch (err) {
      console.warn('[WARN] OTP SMS dispatch error:', err.message);
    }

    return res.status(200).json({
      success: true,
      message: 'If an account exists with that phone number, an OTP has been sent.',
    });
  } catch (err) {
    next(err);
  }
};

exports.setDonorPin = async (req, res, next) => {
  try {
    const { phone, pin, confirmPin } = req.body;

    if (pin !== confirmPin) {
      return res.status(400).json({ success: false, error: 'PIN confirmation does not match.' });
    }

    const donor = await Donor.findOne({ phone: phone.trim() });
    if (!donor) {
      return res.status(404).json({ success: false, error: 'Donor not found.' });
    }

    if (!donor.phoneVerified) {
      return res.status(400).json({ success: false, error: 'Please verify your phone number first.' });
    }

    donor.pinHash = await hashPassword(pin);
    donor.pinSetAt = new Date();
    await donor.save();

    const token = generateToken({ id: donor._id.toString(), role: 'donor' });

    return res.status(200).json({
      success: true,
      token,
      donor: {
        id: donor._id.toString(),
        name: donor.name,
        phone: donor.phone,
        bloodType: donor.bloodType,
      },
    });
  } catch (err) {
    next(err);
  }
};

exports.unlockDonor = async (req, res, next) => {
  try {
    const { phone, pin } = req.body;
    let donor;

    if (phone) {
      donor = await Donor.findOne({ phone: phone.trim(), isDeleted: { $ne: true } });
    } else if (req.user?.id) {
      donor = await Donor.findById(req.user.id);
    } else if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
      try {
        const token = req.headers.authorization.split(' ')[1];
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded && decoded.id) {
          donor = await Donor.findById(decoded.id);
        }
      } catch (err) {}
    }

    if (!donor || donor.isDeleted) {
      return res.status(404).json({ success: false, error: 'Donor account not found.' });
    }

    if (!donor.phoneVerified) {
      return res.status(400).json({
        success: false,
        error: 'Phone number is not verified yet. Please complete verification.',
        unverified: true,
      });
    }

    if (!donor.pinHash) {
      return res.status(400).json({
        success: false,
        error: 'PIN has not been set for this account. Please set your PIN.',
        needsPin: true,
      });
    }

    const isValid = await comparePassword(pin, donor.pinHash);
    if (!isValid) {
      return res.status(401).json({ success: false, error: 'Invalid PIN.' });
    }

    const freshToken = generateToken({ id: donor._id.toString(), role: 'donor' });

    return res.status(200).json({
      success: true,
      token: freshToken,
      donor: {
        id: donor._id.toString(),
        name: donor.name,
        phone: donor.phone,
        bloodType: donor.bloodType,
      },
    });
  } catch (err) {
    next(err);
  }
};

exports.forgotDonorPin = async (req, res, next) => {
  try {
    const { phone } = req.body;
    const donor = await Donor.findOne({ phone: phone.trim() });
    if (donor) {
      const { code, expiresAt } = generateResetCode();
      donor.resetCode = code;
      donor.resetCodeExpiresAt = expiresAt;
      await donor.save();
      try {
        await sendOtp(donor.phone);
      } catch (err) {
        console.warn('[WARN] OTP SMS dispatch error:', err.message);
      }
    }

    return res.status(200).json({
      success: true,
      message: 'If an account exists with that phone number, an OTP has been sent.',
    });
  } catch (err) {
    next(err);
  }
};

exports.resetDonorPin = async (req, res, next) => {
  try {
    const { phone, code, pin, confirmPin } = req.body;

    if (pin !== confirmPin) {
      return res.status(400).json({ success: false, error: 'PIN confirmation does not match.' });
    }

    const isValid = await verifyOtp(phone.trim(), code.trim());
    if (!isValid) {
      return res.status(400).json({ success: false, error: 'Invalid or expired code.' });
    }

    const donor = await Donor.findOne({ phone: phone.trim() });
    if (!donor) {
      return res.status(404).json({ success: false, error: 'Donor not found.' });
    }

    donor.pinHash = await hashPassword(pin);
    donor.pinSetAt = new Date();
    donor.resetCode = null;
    donor.resetCodeExpiresAt = null;
    await donor.save();

    const token = generateToken({ id: donor._id.toString(), role: 'donor' });

    return res.status(200).json({
      success: true,
      message: 'PIN reset successful.',
      token,
      donor: {
        id: donor._id.toString(),
        name: donor.name,
        phone: donor.phone,
        bloodType: donor.bloodType,
      },
    });
  } catch (err) {
    next(err);
  }
};
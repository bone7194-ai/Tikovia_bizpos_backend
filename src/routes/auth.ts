import { Router } from 'express';
import { authController } from '../controllers/authController';
import { authenticate, authorize, authenticateSuperAdmin } from '../middlewares/auth';

const router = Router();

router.post('/login', authController.login);
router.post('/verify-otp', authController.verifyOtp);
router.post('/resend-otp', authController.resendOtp);
router.post('/device-session', authController.deviceSession);
router.get('/devices', authenticate, authController.getDevices);
router.delete('/devices/:id', authenticate, authController.revokeDevice);
router.post('/register', authenticate, authorize('ADMIN'), authController.register);
router.post('/register-tenant', authController.registerTenant);
router.get('/tenant', authController.getTenant);
router.get('/me', authenticate, authController.me);

// Super Admin Auth routes
router.post('/system-login', authController.systemLogin);
router.get('/system-me', authenticateSuperAdmin, authController.systemMe);

export default router;


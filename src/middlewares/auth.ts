import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import prisma from '../config/database';
import { TenantInfo } from './tenant';

export interface AuthRequest extends Request {
  tenant?: TenantInfo;
  user?: {
    id: number;
    username: string;
    role: string;
    tenantId: number;
  };
}

// Short-lived cache (30s) to avoid hitting DB twice on every parallel request and prevent transient DB hiccups from logging users out
interface CachedAuthEntry {
  user: { id: number; username: string; role: string; tenantId: number; isActive: boolean };
  tenant?: TenantInfo;
  expiresAt: number;
}
const authUserCache = new Map<number, CachedAuthEntry>();
const AUTH_CACHE_TTL_MS = 30 * 1000;

export const clearAuthUserCache = (userId?: number) => {
  if (userId !== undefined) {
    authUserCache.delete(userId);
  } else {
    authUserCache.clear();
  }
};

export const authenticate = async (req: AuthRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ code: 'MISSING_TOKEN', message: 'Token xác thực không hợp lệ' });
  }

  const token = authHeader.split(' ')[1];
  let decoded: { id: number; username: string; role: string; tenantId?: number };

  try {
    // Bỏ qua thời hạn hết hạn token (ignoreExpiration: true) để không tự động out tài khoản
    decoded = jwt.verify(token, config.jwt.secret, { ignoreExpiration: true }) as {
      id: number;
      username: string;
      role: string;
      tenantId?: number;
    };
  } catch (jwtError) {
    return res.status(401).json({ code: 'INVALID_TOKEN', message: 'Token xác thực không hợp lệ' });
  }

  try {
    const now = Date.now();
    const cached = authUserCache.get(decoded.id);
    if (cached && now < cached.expiresAt) {
      if (!cached.user.isActive) {
        return res.status(401).json({ code: 'ACCOUNT_DISABLED', message: 'Tài khoản không tồn tại hoặc đã bị khóa' });
      }
      if (cached.tenant) {
        req.tenant = cached.tenant;
      }
      req.user = {
        id: cached.user.id,
        username: cached.user.username,
        role: cached.user.role,
        tenantId: cached.user.tenantId,
      };
      return next();
    }

    // Verify user still exists, is active
    const user = await prisma.user.findUnique({ where: { id: decoded.id } });
    if (!user || !user.isActive) {
      authUserCache.delete(decoded.id);
      return res.status(401).json({ code: 'ACCOUNT_DISABLED', message: 'Tài khoản không tồn tại hoặc đã bị khóa' });
    }

    let resolvedTenant: TenantInfo | undefined = undefined;
    // Auto-sync tenant context from user's tenantId if available
    if (user.tenantId) {
      const userTenant = await prisma.tenant.findUnique({ where: { id: user.tenantId } });
      if (userTenant) {
        resolvedTenant = {
          id: userTenant.id,
          name: userTenant.name,
          subdomain: userTenant.subdomain,
          plan: userTenant.plan,
          isActive: userTenant.isActive,
          expiredAt: userTenant.expiredAt,
        };
        req.tenant = resolvedTenant;
      }
    }

    authUserCache.set(decoded.id, {
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        tenantId: user.tenantId,
        isActive: user.isActive,
      },
      tenant: resolvedTenant,
      expiresAt: now + AUTH_CACHE_TTL_MS,
    });

    req.user = { id: user.id, username: user.username, role: user.role, tenantId: user.tenantId };
    next();
  } catch (dbError) {
    // Lỗi kết nối Database tạm thời -> trả về lỗi máy chủ (500), TUYỆT ĐỐI KHÔNG trả về 401 làm văng tài khoản
    next(dbError);
  }
};

// Role-based authorization
export const authorize = (...roles: string[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ message: 'Bạn không có quyền thực hiện thao tác này' });
    }
    next();
  };
};

export interface SuperAdminRequest extends Request {
  superAdmin?: {
    id: number;
    username: string;
    fullName: string;
  };
}

export const authenticateSuperAdmin = async (req: SuperAdminRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ code: 'MISSING_TOKEN', message: 'Token xác thực không hợp lệ' });
  }

  const token = authHeader.split(' ')[1];
  let decoded: { id: number; username: string; isSuperAdmin: boolean };

  try {
    decoded = jwt.verify(token, config.jwt.secret, { ignoreExpiration: true }) as {
      id: number;
      username: string;
      isSuperAdmin: boolean;
    };
  } catch (jwtError) {
    return res.status(401).json({ code: 'INVALID_TOKEN', message: 'Token xác thực không hợp lệ' });
  }

  if (!decoded.isSuperAdmin) {
    return res.status(403).json({ message: 'Tài khoản không có quyền truy cập hệ thống' });
  }

  try {
    const superAdmin = await prisma.superAdmin.findUnique({ where: { id: decoded.id } });
    if (!superAdmin) {
      return res.status(401).json({ code: 'ACCOUNT_DISABLED', message: 'Tài khoản Super Admin không tồn tại' });
    }

    req.superAdmin = { id: superAdmin.id, username: superAdmin.username, fullName: superAdmin.fullName };
    next();
  } catch (dbError) {
    next(dbError);
  }
};

// Middleware xác thực phối hợp: Cho phép JWT User thông thường HOẶC Driver dùng Shared Secret
export const authenticateDriverOrUser = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      
      // Kiểm tra nếu là Driver dùng Shared Secret
      if (token === config.driverSharedSecret) {
        req.user = {
          id: 0,
          username: 'driver',
          role: 'STAFF',
          tenantId: req.tenant?.id || 1
        };
        return next();
      }
    }
    
    // Nếu không khớp với driver secret, thử xác thực bằng JWT thông thường
    return authenticate(req, res, next);
  } catch (error) {
    return res.status(401).json({ message: 'Lỗi xác thực quyền truy cập' });
  }
};



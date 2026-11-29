import { Request, Response, NextFunction } from 'express';
import { adminAuth, AuthenticatedRequest } from '../../auth/middleware';

/*
 * An allowed address is checked against the account it belongs to: it must
 * exist, be active, carry that address, and have entered its verification
 * code. Each case below sets the account the lookup finds.
 */
let account: Record<string, unknown> | null;
const findUnique = jest.fn(async (_args: { where: { id: string } }) => (account ? { ...account } : null));
jest.mock('../../prisma-client', () => ({
  getPrismaClient: () => ({ user: { findUnique: (args: { where: { id: string } }) => findUnique(args) } }),
}));

function verifiedAccount(email: string) {
  return { email, isActive: true, emailVerificationPending: false };
}

// Mock environment variables
const originalEnv = process.env;

describe('Admin Authentication Middleware', () => {
  let mockRequest: Partial<AuthenticatedRequest>;
  let mockResponse: Partial<Response>;
  let mockNext: NextFunction;

  beforeEach(() => {
    mockRequest = {
      user: undefined,
      headers: {}
    };
    mockResponse = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };
    mockNext = jest.fn();
    account = null;
    findUnique.mockClear();
    
    // Reset environment variables
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('Authentication Required', () => {
    it('should return 401 when no user is authenticated', () => {
      adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockResponse.status).toHaveBeenCalledWith(401);
      expect(mockResponse.json).toHaveBeenCalledWith({
        error: 'Authentication required for admin access'
      });
      expect(mockNext).not.toHaveBeenCalled();
    });
  });

  describe('Environment Variable Configuration', () => {
    it('should return 403 when ADMIN_EMAILS is not set', () => {
      delete process.env.ADMIN_EMAILS;
      mockRequest.user = {
        id: 'test-id',
        email: 'admin@example.com',
        tier: 'premium'
      };

      adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockResponse.status).toHaveBeenCalledWith(403);
      expect(mockResponse.json).toHaveBeenCalledWith({
        error: 'Admin access not configured'
      });
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should return 403 when ADMIN_EMAILS is empty', () => {
      process.env.ADMIN_EMAILS = '';
      mockRequest.user = {
        id: 'test-id',
        email: 'admin@example.com',
        tier: 'premium'
      };

      adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockResponse.status).toHaveBeenCalledWith(403);
      expect(mockResponse.json).toHaveBeenCalledWith({
        error: 'Admin access not configured'
      });
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should return 403 when ADMIN_EMAILS contains only whitespace', () => {
      process.env.ADMIN_EMAILS = '   ';
      mockRequest.user = {
        id: 'test-id',
        email: 'admin@example.com',
        tier: 'premium'
      };

      adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockResponse.status).toHaveBeenCalledWith(403);
      expect(mockResponse.json).toHaveBeenCalledWith({
        error: 'Admin access not configured'
      });
      expect(mockNext).not.toHaveBeenCalled();
    });
  });

  describe('Email Access Control', () => {
    it('should allow access for email in ADMIN_EMAILS', async () => {
      process.env.ADMIN_EMAILS = 'admin@example.com,another@example.com';
      mockRequest.user = {
        id: 'test-id',
        email: 'admin@example.com',
        tier: 'premium'
      };
      account = verifiedAccount('admin@example.com');

      await adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockNext).toHaveBeenCalled();
      expect(mockResponse.status).not.toHaveBeenCalled();
      expect(mockResponse.json).not.toHaveBeenCalled();
    });

    it('should allow access for email in ADMIN_EMAILS with spaces', async () => {
      process.env.ADMIN_EMAILS = ' admin@example.com , another@example.com ';
      mockRequest.user = {
        id: 'test-id',
        email: 'admin@example.com',
        tier: 'premium'
      };
      account = verifiedAccount('admin@example.com');

      await adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockNext).toHaveBeenCalled();
      expect(mockResponse.status).not.toHaveBeenCalled();
      expect(mockResponse.json).not.toHaveBeenCalled();
    });

    it('should allow access for email in ADMIN_EMAILS (case insensitive)', async () => {
      process.env.ADMIN_EMAILS = 'ADMIN@EXAMPLE.COM,another@example.com';
      mockRequest.user = {
        id: 'test-id',
        email: 'admin@example.com',
        tier: 'premium'
      };
      account = verifiedAccount('admin@example.com');

      await adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockNext).toHaveBeenCalled();
      expect(mockResponse.status).not.toHaveBeenCalled();
      expect(mockResponse.json).not.toHaveBeenCalled();
    });

    it('should deny access for email not in ADMIN_EMAILS', () => {
      process.env.ADMIN_EMAILS = 'admin@example.com,another@example.com';
      mockRequest.user = {
        id: 'test-id',
        email: 'unauthorized@example.com',
        tier: 'premium'
      };

      adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockResponse.status).toHaveBeenCalledWith(403);
      expect(mockResponse.json).toHaveBeenCalledWith({
        error: 'Admin access denied'
      });
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should deny access for email not in ADMIN_EMAILS (case insensitive)', () => {
      process.env.ADMIN_EMAILS = 'admin@example.com,another@example.com';
      mockRequest.user = {
        id: 'test-id',
        email: 'UNAUTHORIZED@EXAMPLE.COM',
        tier: 'premium'
      };

      adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockResponse.status).toHaveBeenCalledWith(403);
      expect(mockResponse.json).toHaveBeenCalledWith({
        error: 'Admin access denied'
      });
      expect(mockNext).not.toHaveBeenCalled();
    });
  });

  describe('Multiple Admin Emails', () => {
    it('should allow access for first email in list', async () => {
      process.env.ADMIN_EMAILS = 'first@example.com,second@example.com,third@example.com';
      mockRequest.user = {
        id: 'test-id',
        email: 'first@example.com',
        tier: 'premium'
      };
      account = verifiedAccount('first@example.com');

      await adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockNext).toHaveBeenCalled();
      expect(mockResponse.status).not.toHaveBeenCalled();
      expect(mockResponse.json).not.toHaveBeenCalled();
    });

    it('should allow access for middle email in list', async () => {
      process.env.ADMIN_EMAILS = 'first@example.com,second@example.com,third@example.com';
      mockRequest.user = {
        id: 'test-id',
        email: 'second@example.com',
        tier: 'premium'
      };
      account = verifiedAccount('second@example.com');

      await adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockNext).toHaveBeenCalled();
      expect(mockResponse.status).not.toHaveBeenCalled();
      expect(mockResponse.json).not.toHaveBeenCalled();
    });

    it('should allow access for last email in list', async () => {
      process.env.ADMIN_EMAILS = 'first@example.com,second@example.com,third@example.com';
      mockRequest.user = {
        id: 'test-id',
        email: 'third@example.com',
        tier: 'premium'
      };
      account = verifiedAccount('third@example.com');

      await adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockNext).toHaveBeenCalled();
      expect(mockResponse.status).not.toHaveBeenCalled();
      expect(mockResponse.json).not.toHaveBeenCalled();
    });
  });

  describe('The account behind the address', () => {
    beforeEach(() => {
      process.env.ADMIN_EMAILS = 'admin@example.com';
      mockRequest.user = { id: 'admin-id', email: 'admin@example.com', tier: 'premium' };
    });

    /*
     * An operator address with no account yet could otherwise be registered by
     * anyone and used at once: the JWT carries the address, and nothing read
     * the account behind it. That registration now waits on a code mailed to
     * the operator's own inbox.
     */
    it('refuses an operator address whose account has not entered its code', async () => {
      account = { email: 'admin@example.com', isActive: true, emailVerificationPending: true };

      await adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'admin-id' } }));
      expect(mockResponse.status).toHaveBeenCalledWith(403);
      expect(mockResponse.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'EMAIL_NOT_VERIFIED' }));
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('refuses a session whose account no longer exists', async () => {
      account = null;

      await adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockResponse.status).toHaveBeenCalledWith(401);
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('refuses a deactivated operator account', async () => {
      account = { email: 'admin@example.com', isActive: false, emailVerificationPending: false };

      await adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockResponse.status).toHaveBeenCalledWith(401);
      expect(mockNext).not.toHaveBeenCalled();
    });

    // Accounts from before the code was required carry nothing pending.
    it('lets in an operator account from before the code was required', async () => {
      account = verifiedAccount('admin@example.com');

      await adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(mockNext).toHaveBeenCalled();
    });

    it('does not look the account up for an address that is not allowed', async () => {
      mockRequest.user = { id: 'someone', email: 'someone@example.com', tier: 'premium' };

      await adminAuth(mockRequest as AuthenticatedRequest, mockResponse as Response, mockNext);

      expect(findUnique).not.toHaveBeenCalled();
      expect(mockResponse.status).toHaveBeenCalledWith(403);
    });
  });
});

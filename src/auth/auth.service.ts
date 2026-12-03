import { ReferralsService } from '../referrals/referrals.service';
import { normalizeLanguages } from '../common/spoken-languages';
import {
  Injectable, BadRequestException, ConflictException, UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import * as CryptoJS from 'crypto-js';
import { User } from '../users/user.entity';
import { LoginDto } from './dto/login.dto';
import { AuditLog } from '../platform/audit-log.entity';
import { OAuth2Client } from 'google-auth-library';
import { randomInt, randomUUID } from 'crypto';
import { RegistrationOtpService } from './registration-otp.service';
import { VerifyRegistrationDto } from './dto/verify-registration.dto';
import { UserEmail } from '../users/user-email.entity';

export interface LoginContext {
  ipAddress?: string;
  device?: string;
}

@Injectable()
export class AuthService {
  private readonly googleClient = new OAuth2Client();
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(AuditLog)
    private readonly auditRepo: Repository<AuditLog>,
    @InjectRepository(UserEmail)
    private readonly userEmailRepo: Repository<UserEmail>,
    private readonly jwtService: JwtService,
    private readonly registrationOtpService: RegistrationOtpService,
    private readonly referrals: ReferralsService,
  ) {}

  private decryptOrUsePlainPassword(password: string): string {
    const secret = process.env.CRYPTO_SECRET?.trim();
    if (!secret) throw new Error('CRYPTO_SECRET must be configured in .env');
    try {
      const bytes = CryptoJS.AES.decrypt(password, secret);
      const decrypted = bytes.toString(CryptoJS.enc.Utf8);
      return decrypted || password;
    } catch {
      return password;
    }
  }

  private signUserToken(user: User, sessionId?: string) {
    const payload = {
      sub: user.id,
      email: user.email,
      plan: user.plan,
      role: user.role || 'user',
      sid: sessionId,
    };
    // Member sessions are renewed by the app (POST /auth/refresh) while in use,
    // so they only lapse after a long absence. Staff tokens keep the default.
    if ((user.role || 'user') === 'user') {
      return this.jwtService.sign(payload, { expiresIn: process.env.USER_SESSION_EXPIRES_IN?.trim() || '30d' });
    }
    return this.jwtService.sign(payload);
  }

  /**
   * Sliding session for members: swaps a still-valid token for a fresh one
   * with the same session id. Logged-out tokens are rejected by the JWT guard.
   */
  async refreshUserToken(token?: string) {
    let payload: { sub?: string; sid?: string } | null = null;
    try {
      payload = token ? (this.jwtService.verify(token) as { sub?: string; sid?: string }) : null;
    } catch {
      payload = null;
    }
    if (!payload?.sub) throw new UnauthorizedException('Session has expired. Please log in again.');
    const user = await this.userRepo.findOne({ where: { id: payload.sub } });
    if (!user || user.status !== 'active' || user.role !== 'user') {
      throw new UnauthorizedException('This account is no longer active.');
    }
    return { access_token: this.signUserToken(user, payload.sid) };
  }

  private async loginUserForEmail(emailInput: string): Promise<User | null> {
    const email = emailInput.trim().toLowerCase();
    const primary = await this.userRepo.createQueryBuilder('u').addSelect('u.password').where('u.email = :email', { email }).getOne();
    if (primary) return primary;
    const alias = await this.userEmailRepo.findOne({ where: { email, loginEnabled: true }, relations: ['user'] });
    if (!alias?.user) return null;
    const user = await this.userRepo.createQueryBuilder('u').addSelect('u.password').where('u.id = :id', { id: alias.user.id }).getOne();
    return user || null;
  }

  private async startSession(user: User, context: LoginContext = {}) {
    const now = new Date();
    const ip = context.ipAddress && context.ipAddress !== 'Unknown' ? context.ipAddress.slice(0, 64) : null;
    if (ip) await this.userRepo.update(user.id, { lastLoginIp: ip }).catch(() => undefined);
    try {
      const log = await this.auditRepo.save(this.auditRepo.create({
        userId: user.id,
        user: user.name || user.email,
        email: user.email || null,
        activity: 'Logged in',
        ipAddress: context.ipAddress || 'Unknown',
        action: 'Active',
        module: 'Authentication',
        role: user.role || 'user',
        device: (context.device || 'Unknown device').slice(0, 255),
        loginAt: now,
        lastActivityAt: now,
      }));
      log.sessionId = log.id;
      return this.auditRepo.save(log);
    } catch (error) {
      // MySQL recovery mode can be temporarily read-only. A valid login must
      // still work; session auditing can resume after the database is repaired.
      console.warn('Login audit unavailable; continuing without a persisted session.', error);
      return { sessionId: undefined };
    }
  }

  private async rejectLogin(email: string, context: LoginContext, message: string): Promise<never> {
    try {
      await this.auditRepo.save(this.auditRepo.create({
        user: email.trim().toLowerCase() || 'Unknown user',
        activity: 'Failed login attempt',
        ipAddress: context.ipAddress || 'Unknown',
        action: 'Failed',
        module: 'Authentication',
        device: (context.device || 'Unknown device').slice(0, 255),
      }));
    } catch (error) {
      console.warn('Failed-login audit unavailable.', error);
    }
    throw new UnauthorizedException(message);
  }

  async touchSession(token?: string) {
    const payload = this.readToken(token);
    if (!payload?.sid) return { updated: false };
    const log = await this.auditRepo.findOne({ where: { sessionId: payload.sid } });
    if (!log || log.logoutAt) return { updated: false };
    log.lastActivityAt = new Date();
    log.durationSeconds = Math.max(0, Math.floor((log.lastActivityAt.getTime() - log.loginAt.getTime()) / 1000));
    await this.auditRepo.save(log);
    return { updated: true };
  }

  async endSession(token?: string) {
    const payload = this.readToken(token);
    if (!payload?.sid) return;
    const log = await this.auditRepo.findOne({ where: { sessionId: payload.sid } });
    if (!log || log.logoutAt) return;
    const now = new Date();
    log.logoutAt = now;
    log.lastActivityAt = now;
    log.durationSeconds = Math.max(0, Math.floor((now.getTime() - log.loginAt.getTime()) / 1000));
    log.activity = 'Logged out';
    log.action = 'Completed';
    await this.auditRepo.save(log);
  }

  private readToken(token?: string): { sid?: string } | null {
    if (!token) return null;
    try {
      return this.jwtService.verify(token) as { sid?: string };
    } catch {
      return null;
    }
  }

  requestRegistrationOtp(email: string) {
    return this.registrationOtpService.request(email);
  }

  requestPasswordResetOtp(email: string) {
    return this.registrationOtpService.requestPasswordReset(email);
  }

  async resetPassword(emailInput: string, otp: string, newPassword: string) {
    const email = emailInput.trim().toLowerCase();
    const user = await this.loginUserForEmail(email);
    if (!user) throw new UnauthorizedException('No account was found with this email address.');

    await this.registrationOtpService.verify(email, otp);
    user.password = await bcrypt.hash(newPassword, 12);
    await this.userRepo.save(user);
    return { message: 'Password updated successfully.' };
  }

  async register(dto: VerifyRegistrationDto, context: LoginContext = {}) {
    const email = dto.email.trim().toLowerCase();
    const hasGpsCoordinates = dto.locationLatitude != null || dto.locationLongitude != null;
    if (hasGpsCoordinates && (dto.locationLatitude == null || dto.locationLongitude == null || dto.locationAccuracy == null || dto.locationAccuracy > 1500)) {
      throw new BadRequestException('A precise GPS location is required. Please enable Precise Location and try again.');
    }
    const birthDate = new Date(`${dto.birthDate}T00:00:00Z`);
    const minimumBirthDate = new Date();
    minimumBirthDate.setUTCHours(0, 0, 0, 0);
    minimumBirthDate.setUTCFullYear(minimumBirthDate.getUTCFullYear() - 18);
    if (Number.isNaN(birthDate.getTime()) || birthDate.toISOString().slice(0, 10) !== dto.birthDate || birthDate > minimumBirthDate) {
      throw new BadRequestException('You must be at least 18 years old to create an account.');
    }
    const today = new Date();
    const birthdayPending = today.getUTCMonth() < birthDate.getUTCMonth()
      || (today.getUTCMonth() === birthDate.getUTCMonth() && today.getUTCDate() < birthDate.getUTCDate());
    const age = today.getUTCFullYear() - birthDate.getUTCFullYear() - (birthdayPending ? 1 : 0);
    if (age > 90) {
      throw new BadRequestException('You must be 90 years old or younger to create an account.');
    }

    const existing = await this.userRepo.findOne({ where: { email } });
    if (existing) {
      throw new ConflictException('An account with this email already exists.');
    }

    await this.registrationOtpService.verify(email, dto.otp);

    const hashed = await bcrypt.hash(dto.password, 12);
    const user = this.userRepo.create({
      name: dto.name,
      email,
      password: hashed,
      birthDate,
      gender: dto.gender,
      city: dto.city,
      spokenLanguages: normalizeLanguages(dto.spokenLanguages),
      locationLatitude: dto.locationLatitude,
      locationLongitude: dto.locationLongitude,
      plan: 'free',
      planExpiresAt: null,
      status: 'active',
      emailVerifiedAt: new Date(),
      signupIp: context.ipAddress && context.ipAddress !== 'Unknown' ? context.ipAddress.slice(0, 64) : null,
    });
    const saved = await this.userRepo.save(user);
    await this.referrals.attach(saved.id, dto.referralCode);
    await this.referrals.tryReward(saved.id);
    this.registrationOtpService.sendWelcomeEmail(saved.email, saved.name);
    const { password: _, signupIp: _ip, ...safe } = saved as any;
    return { message: 'Account created successfully', user: safe };
  }

  async login(dto: LoginDto, context: LoginContext = {}) {
    const email = dto.email.trim().toLowerCase();
    const user = await this.loginUserForEmail(email);

    if (!user) return this.rejectLogin(email, context, 'Invalid email or password.');
    if (user.role !== 'user') {
      return this.rejectLogin(email, context, 'Please use the management login for this account.');
    }

    const match = await bcrypt.compare(dto.password, user.password);
    if (!match) return this.rejectLogin(email, context, 'Invalid email or password.');

    const reactivated = user.status === 'deactivated';
    if (reactivated) {
      user.status = 'active';
      await this.userRepo.save(user);
    } else if (user.status !== 'active') {
      return this.rejectLogin(email, context, 'This account is not active. Please contact support.');
    }

    const session = await this.startSession(user, context);
    const token = this.signUserToken(user, session.sessionId);

    return {
      access_token: token,
      reactivated,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        plan: user.plan,
        role: user.role,
        onboardingCompleted: user.onboardingCompleted,
      },
    };
  }

  async googleLogin(credential: string, context: LoginContext = {}, referralCode?: string) {
    const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
    if (!clientId) {
      throw new UnauthorizedException('Google sign-in is not configured on the server.');
    }

    let payload;
    try {
      const ticket = await this.googleClient.verifyIdToken({ idToken: credential, audience: clientId });
      payload = ticket.getPayload();
    } catch {
      throw new UnauthorizedException('Google sign-in could not be verified. Please try again.');
    }

    const email = payload?.email?.trim().toLowerCase();
    if (!email || !payload?.email_verified) {
      throw new UnauthorizedException('A verified Google email is required.');
    }

    let user = await this.userRepo.findOne({ where: { email } });
    let isNewUser = false;

    if (user) {
      if (user.role !== 'user') {
        throw new UnauthorizedException('Please use the management login for this account.');
      }
      if (user.status !== 'active') {
        throw new UnauthorizedException('This account is not active. Please contact support.');
      }
      if (!user.emailVerifiedAt) {
        user.emailVerifiedAt = new Date();
        user = await this.userRepo.save(user);
      }
    } else {
      const password = await bcrypt.hash(randomUUID(), 12);
      user = await this.userRepo.save(this.userRepo.create({
        name: payload.name?.trim() || email.split('@')[0],
        email,
        password,
        avatarUrl: payload.picture || undefined,
        role: 'user',
        plan: 'free',
        planExpiresAt: null,
        status: 'active',
        onboardingCompleted: false,
        emailVerifiedAt: new Date(),
        signupIp: context.ipAddress && context.ipAddress !== 'Unknown' ? context.ipAddress.slice(0, 64) : null,
      }));
      isNewUser = true;
      await this.referrals.attach(user.id, referralCode);
      this.registrationOtpService.sendWelcomeEmail(user.email, user.name);
    }

    const session = await this.startSession(user, context);
    const token = this.signUserToken(user, session.sessionId);

    return {
      access_token: token,
      isNewUser,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        plan: user.plan,
        role: user.role,
        onboardingCompleted: user.onboardingCompleted,
      },
    };
  }

  /** Guest accounts created per IP in the last hour (simple abuse guard, per server process). */
  private readonly guestCreations = new Map<string, number[]>();
  private static readonly GUESTS_PER_IP_PER_HOUR = 10;

  /**
   * One-tap guest login: creates a throwaway member account with a generated
   * name and no email/password from the user. The account lives until the
   * guest logs out (see endGuestSession), and the name can be edited.
   */
  async guestLogin(context: LoginContext = {}, referralCode?: string) {
    const ip = context.ipAddress || 'unknown';
    const hourAgo = Date.now() - 60 * 60 * 1000;
    const recent = (this.guestCreations.get(ip) || []).filter((at) => at > hourAgo);
    if (recent.length >= AuthService.GUESTS_PER_IP_PER_HOUR) {
      throw new UnauthorizedException('Too many guest sessions from this network. Please try again later.');
    }
    recent.push(Date.now());
    this.guestCreations.set(ip, recent);
    if (this.guestCreations.size > 5000) this.guestCreations.clear();

    const user = await this.userRepo.save(this.userRepo.create({
      name: `Guest-${randomInt(10000, 100000)}`,
      // Internal placeholder only; never emailed. ".invalid" can never be a real domain.
      email: `guest-${randomUUID()}@guest.reelaxy.invalid`,
      password: await bcrypt.hash(randomUUID(), 10),
      role: 'user',
      plan: 'free',
      planExpiresAt: null,
      status: 'active',
      onboardingCompleted: true,
      isGuest: true,
      // Guests count as men: they see women in Discover, and women see them.
      gender: 'male',
      signupIp: context.ipAddress && context.ipAddress !== 'Unknown' ? context.ipAddress.slice(0, 64) : null,
    }));

    // Guests can join with an invite; the reward is paid once they make the account permanent.
    await this.referrals.attach(user.id, referralCode);

    const session = await this.startSession(user, context);
    const token = this.signUserToken(user, session.sessionId);
    return {
      access_token: token,
      isGuest: true,
      user: {
        id: user.id,
        name: user.name,
        email: null,
        plan: user.plan,
        role: user.role,
        onboardingCompleted: true,
        isGuest: true,
      },
    };
  }

  /** On logout a guest account is closed for good: nobody can sign back in to it. */
  async endGuestAccount(token?: string) {
    if (!token) return;
    let userId: string | undefined;
    try {
      userId = (this.jwtService.verify(token) as { sub?: string }).sub;
    } catch {
      return;
    }
    if (!userId) return;
    await this.userRepo.update({ id: userId, isGuest: true }, { status: 'deactivated', isOnline: false });
  }

  async adminLogin(dto: LoginDto, context: LoginContext = {}) {
    const decryptedPassword = this.decryptOrUsePlainPassword(dto.password);

    // 2. Find user
    const user = await this.userRepo
      .createQueryBuilder('u')
      .addSelect('u.password')
      .where('u.email = :email', { email: dto.email })
      .getOne();

    if (!user) return this.rejectLogin(dto.email, context, 'Invalid email or password.');

    // 3. Ensure role is admin or super_admin
    if (user.role !== 'admin' && user.role !== 'super_admin') {
      return this.rejectLogin(dto.email, context, 'Access denied. Admin privileges required.');
    }

    // 4. Verify password
    const match = await bcrypt.compare(decryptedPassword, user.password);
    if (!match) return this.rejectLogin(dto.email, context, 'Invalid email or password.');

    const session = await this.startSession(user, context);
    const token = this.signUserToken(user, session.sessionId);

    return {
      access_token: token,
      user: { id: user.id, name: user.name, email: user.email, role: user.role },
    };
  }

  async superAdminLogin(dto: LoginDto, context: LoginContext = {}) {
    const decryptedPassword = this.decryptOrUsePlainPassword(dto.password);

    const user = await this.userRepo
      .createQueryBuilder('u')
      .addSelect('u.password')
      .where('u.email = :email', { email: dto.email })
      .getOne();

    if (!user) return this.rejectLogin(dto.email, context, 'Invalid email or password.');

    if (user.role !== 'super_admin') {
      return this.rejectLogin(dto.email, context, 'Access denied. Super Admin privileges required.');
    }

    const match = await bcrypt.compare(decryptedPassword, user.password);
    if (!match) return this.rejectLogin(dto.email, context, 'Invalid email or password.');

    const session = await this.startSession(user, context);
    const token = this.signUserToken(user, session.sessionId);

    return {
      access_token: token,
      user: { id: user.id, name: user.name, email: user.email, role: user.role },
    };
  }

  async managementLogin(dto: LoginDto & { role: string }, context: LoginContext = {}) {
    // Each portal accepts only its own role, matching the dashboard route
    // guard; another role's credentials are rejected like a wrong password.
    const roleMap: Record<string, string[]> = {
      admin: ['admin'],
      'super-admin': ['super_admin'],
      sales: ['sales'],
      support: ['support'],
    };

    const allowedRoles = roleMap[dto.role];
    if (!allowedRoles) {
      return this.rejectLogin(dto.email, context, 'Unknown management role.');
    }

    const user = await this.userRepo
      .createQueryBuilder('u')
      .addSelect('u.password')
      .where('u.email = :email', { email: dto.email })
      .getOne();

    if (!user) return this.rejectLogin(dto.email, context, 'Invalid email or password.');
    if (!allowedRoles.includes(user.role)) {
      return this.rejectLogin(dto.email, context, 'Invalid email or password.');
    }

    const password = this.decryptOrUsePlainPassword(dto.password);
    const match = await bcrypt.compare(password, user.password);
    if (!match) return this.rejectLogin(dto.email, context, 'Invalid email or password.');

    const session = await this.startSession(user, context);
    const token = this.signUserToken(user, session.sessionId);
    return {
      access_token: token,
      user: { id: user.id, name: user.name, email: user.email, role: user.role },
    };
  }
}

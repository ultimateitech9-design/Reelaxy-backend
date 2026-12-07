import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import * as bcrypt from 'bcryptjs';
import { AuthGuard } from '@nestjs/passport';
import { User } from '../users/user.entity';
import { Contact } from '../support/contact.entity';
import { MatchRelation, MatchStatus } from '../matches/match.entity';
import { Payment } from '../platform/payment.entity';
import { SubscriptionPlan } from '../platform/subscription-plan.entity';
import { VerificationRequest, VerificationStatus } from '../platform/verification-request.entity';
import { NotificationStatus, PlatformNotification } from '../platform/platform-notification.entity';
import { AuditLog } from '../platform/audit-log.entity';
import { PlatformSetting } from '../platform/platform-setting.entity';
import { PlatformRole } from '../platform/role.entity';
import { IsEmail, IsString, MinLength, IsOptional, IsNumber, IsArray, IsBoolean, IsDateString, IsInt, Max, MaxLength, Min, Matches } from 'class-validator';
import { Roles, RolesGuard } from '../auth/roles.guard';
import { Coordinator } from '../coordinators/coordinator.entity';
import { UserActivityService } from '../users/user-activity.service';
import { AdminAccountsService } from '../admin/admin-accounts.service';
import { AdminCoordinatorStatusDto } from '../admin/admin-coordinator-status.dto';
import { PaymentsService } from '../payments/payments.service';
import { requestContext } from '../common/request-context';
import { CoinTransaction } from '../users/coin-transaction.entity';
import { VideoCall } from '../messages/video-call.entity';
import { DEFAULT_DIRECT_CALL_SETTINGS, DirectCallSettings } from '../direct-calls/direct-calls.service';
import { IpBlockService } from '../security/ip-block.service';
import { AccountHistoryService, actorFrom } from '../account-history/account-history.service';

export class CreatePlatformUserDto {
  @IsString()
  @MinLength(2)
  name: string;

  @IsEmail()
  email: string;

  @IsString()
  @MinLength(6)
  password: string;

  @IsOptional()
  @IsString()
  role?: string;
}

export class CreateNotificationDto {
  @IsString()
  campaign: string;

  @IsOptional()
  @IsString()
  type?: string;

  @IsOptional()
  @IsString()
  audience?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  description: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  discountPercent?: number;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  ctaLabel?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  @Matches(/^(\/|https?:\/\/)/, { message: 'ctaUrl must be a site path or an http(s) URL.' })
  ctaUrl?: string;

  @IsOptional()
  @IsDateString()
  startsAt?: string;

  @IsOptional()
  @IsDateString()
  endsAt?: string;
}

export class UpdateNotificationDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  campaign?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  audience?: string;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  discountPercent?: number;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  ctaLabel?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  @Matches(/^(\/|https?:\/\/)/, { message: 'ctaUrl must be a site path or an http(s) URL.' })
  ctaUrl?: string;

  @IsOptional()
  @IsDateString()
  startsAt?: string;

  @IsOptional()
  @IsDateString()
  endsAt?: string;
}

export class RejectNotificationDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason: string;
}

export class CreateRoleDto {
  @IsString()
  role: string;

  @IsOptional()
  @IsNumber()
  permissions?: number;

  @IsOptional()
  @IsString()
  status?: string;
}

export class SavePlanDto {
  @IsString()
  displayName: string;

  @IsNumber()
  price: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  features?: string[];

  @IsOptional()
  @IsString()
  status?: string;
}

export class UpdatePlatformUserDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  @Matches(/^$|^\+?[0-9][0-9\s-]{6,19}$/, { message: 'Enter a valid phone number.' })
  phone?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  birthDate?: string;

  @IsOptional()
  @IsString()
  gender?: string;

  @IsOptional()
  @IsString()
  profession?: string;

  @IsOptional()
  @IsString()
  height?: string;

  @IsOptional()
  @IsString()
  city?: string;

  @IsOptional()
  @IsString()
  religion?: string;

  @IsOptional()
  @IsString()
  bio?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  interests?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  hobbies?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  personality?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  photos?: string[];

  @IsOptional()
  @IsString()
  plan?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  role?: string;

  @IsOptional()
  @IsBoolean()
  isVerified?: boolean;
}

export class ActivateUserPlanDto {
  @IsString()
  userId: string;

  @IsString()
  plan: 'free' | 'gold' | 'platinum';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  durationDays?: number;
}

@Controller('api')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles('admin', 'super_admin')
export class PlatformApiController {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(Contact)
    private readonly contactRepo: Repository<Contact>,
    @InjectRepository(MatchRelation)
    private readonly matchRepo: Repository<MatchRelation>,
    @InjectRepository(Payment)
    private readonly paymentRepo: Repository<Payment>,
    @InjectRepository(SubscriptionPlan)
    private readonly planRepo: Repository<SubscriptionPlan>,
    @InjectRepository(VerificationRequest)
    private readonly verificationRepo: Repository<VerificationRequest>,
    @InjectRepository(PlatformNotification)
    private readonly notificationRepo: Repository<PlatformNotification>,
    @InjectRepository(AuditLog)
    private readonly auditRepo: Repository<AuditLog>,
    @InjectRepository(PlatformSetting)
    private readonly settingRepo: Repository<PlatformSetting>,
    @InjectRepository(PlatformRole)
    private readonly roleRepo: Repository<PlatformRole>,
    private readonly userActivity: UserActivityService,
    private readonly adminAccounts: AdminAccountsService,
    private readonly paymentsService: PaymentsService,
    private readonly ipBlocks: IpBlockService,
    private readonly history: AccountHistoryService,
  ) {}

  /** Sign-up and last-login IPs, how many accounts share each, and whether each is blocked. */
  private async ipDetails(userId: string) {
    const row = await this.userRepo.createQueryBuilder('u').select('u.id').addSelect(['u.signupIp', 'u.lastLoginIp']).where('u.id = :userId', { userId }).getOne();
    const ips = [row?.signupIp, row?.lastLoginIp].filter((ip): ip is string => Boolean(ip));
    const counts = await this.ipBlocks.accountCounts(ips);
    const describe = async (ip: string | null | undefined) => ip ? { ip, accounts: counts.get(ip) ?? 1, blocked: await this.ipBlocks.isBlocked(ip) } : null;
    return { signupIp: await describe(row?.signupIp), lastLoginIp: await describe(row?.lastLoginIp) };
  }

  private async creationOrigins(users: User[]) {
    const ids = [...new Set(users.map(user => user.createdByCoordinatorId).filter(Boolean))];
    const coordinators = ids.length ? await this.userRepo.manager.getRepository(Coordinator).find({ where: { id: In(ids) }, select: ['id', 'name', 'email', 'createdAt'] }) : [];
    const byId = new Map(coordinators.map(coordinator => [coordinator.id, coordinator]));
    return new Map(users.map(user => [user.id, {
      registrationSource: user.createdByCoordinatorId ? 'coordinator' : 'direct',
      createdByCoordinatorId: user.createdByCoordinatorId || null,
      createdByCoordinator: byId.get(user.createdByCoordinatorId) || null,
    }]));
  }

  // ---- Reelaxy wallet model: revenue = completed coin recharges (1 coin = ₹1). ----
  private async walletRecharges() {
    const rows = await this.userRepo.manager.getRepository(CoinTransaction).find({
      where: { type: 'recharge', status: 'completed' },
      order: { createdAt: 'ASC' },
    });
    const userIds = [...new Set(rows.map((row) => row.userId).filter(Boolean))] as string[];
    const users = userIds.length ? await this.userRepo.find({ where: { id: In(userIds) }, select: ['id', 'name'] }) : [];
    const names = new Map(users.map((user) => [user.id, user.name]));
    return rows.map((row) => ({
      id: row.id,
      userId: row.userId,
      user: (row.userId && names.get(row.userId)) || 'Deleted user',
      coins: row.userCoins || row.grossCoins,
      amount: Number(row.amountPaise || 0) / 100,
      couponCode: row.couponCode,
      createdAt: row.createdAt,
    }));
  }

  private async callSettings(): Promise<DirectCallSettings> {
    const row = await this.userRepo.manager.getRepository(PlatformSetting).findOne({ where: { key: 'direct_calls' } });
    return { ...DEFAULT_DIRECT_CALL_SETTINGS, ...((row?.value || {}) as Partial<DirectCallSettings>) };
  }

  private packLabel(coins: number) { return `${coins.toLocaleString('en-IN')} coins`; }

  private dayKey(date: Date) {
    return date.toLocaleString('en-US', { weekday: 'short' });
  }

  private periodDelta(current: number, previous: number) {
    if (previous === 0) return current === 0 ? '0%' : '+100%';
    const value = ((current - previous) / previous) * 100;
    return `${value >= 0 ? '+' : ''}${value.toFixed(1)}%`;
  }

  private normalizeRole(value?: string) {
    return String(value || 'user').toLowerCase().replace(/[- ]/g, '_');
  }

  private requestUser(request: any): { userId: string; role: string } {
    return {
      userId: String(request?.user?.userId || ''),
      role: this.normalizeRole(request?.user?.role),
    };
  }

  private statusLabel(status: string) {
    return status === 'active' ? 'Active' : status === 'banned' ? 'Banned' : status === 'suspended' || status === 'deactivated' ? 'Suspended' : 'Under Review';
  }

  private campaignResponse(campaign: PlatformNotification) {
    const ctr = campaign.impressions > 0 ? Number(((campaign.clicks / campaign.impressions) * 100).toFixed(2)) : 0;
    return {
      id: campaign.id,
      campaign: campaign.campaign,
      description: campaign.description,
      type: campaign.type,
      audience: campaign.audience,
      discountPercent: campaign.discountPercent,
      ctaLabel: campaign.ctaLabel,
      ctaUrl: campaign.ctaUrl,
      placement: campaign.placement,
      status: campaign.status,
      createdByUserId: campaign.createdByUserId,
      createdByRole: campaign.createdByRole,
      approvedByUserId: campaign.approvedByUserId,
      submittedAt: campaign.submittedAt,
      approvedAt: campaign.approvedAt,
      rejectedAt: campaign.rejectedAt,
      rejectionReason: campaign.rejectionReason,
      startsAt: campaign.startsAt,
      endsAt: campaign.endsAt,
      impressions: campaign.impressions,
      clicks: campaign.clicks,
      dismissals: campaign.dismissals,
      ctr,
      createdAt: campaign.createdAt,
      updatedAt: campaign.updatedAt,
    };
  }

  private validateCampaignDates(startsAt?: Date | null, endsAt?: Date | null) {
    if (startsAt && endsAt && endsAt <= startsAt) {
      throw new BadRequestException('Campaign end date must be after its start date.');
    }
  }

  private canAccessCampaign(campaign: PlatformNotification, actor: { userId: string; role: string }) {
    return actor.role === 'admin'
      || actor.role === 'super_admin'
      || (actor.role === 'sales' && campaign.createdByUserId === actor.userId);
  }

  private audienceMatches(audience: string, user: User) {
    const value = String(audience || 'All users').trim().toLowerCase();
    if (value === 'all' || value === 'all users' || value === 'everyone') return true;
    if (value.includes('premium')) return user.plan === 'gold' || user.plan === 'platinum';
    if (value.includes('free')) return user.plan === 'free';
    if (value.includes('gold')) return user.plan === 'gold';
    if (value.includes('platinum') || value.includes('elite')) return user.plan === 'platinum';
    if (value.startsWith('city:')) return String(user.city || '').toLowerCase() === value.slice(5).trim();
    return false;
  }

  private async visibleCampaignForUser(id: string, request: any) {
    const user = await this.userRepo.findOne({ where: { id: this.requestUser(request).userId } });
    const campaign = await this.notificationRepo.findOne({ where: { id, status: 'active' } });
    const now = new Date();
    if (!user
      || !campaign
      || (campaign.startsAt && campaign.startsAt > now)
      || (campaign.endsAt && campaign.endsAt < now)
      || !this.audienceMatches(campaign.audience, user)) {
      throw new NotFoundException('Campaign not found.');
    }
    return campaign;
  }

  private initials(name: string) {
    return name
      .split(' ')
      .map((part) => part[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();
  }

  private currencySymbol(currency?: string) {
    return 'Rs ';
  }

  private normalizeSubscriptionPlan(plan: SubscriptionPlan) {
    return {
      displayName: plan.displayName,
      price: Number(plan.price),
      currency: plan.currency,
      features: plan.features || [],
    };
  }

  /** Descriptive log entry, recorded under the staff member making the request. */
  private async audit(module: string, action: string, activity: string) {
    const actor = requestContext.actor();
    requestContext.markAudited();
    await this.auditRepo.save(this.auditRepo.create({
      userId: actor?.userId || (null as any),
      user: actor?.name || 'system',
      email: actor?.email || null,
      role: actor?.role || (null as any),
      module,
      action,
      activity,
      ipAddress: actor?.ip || '127.0.0.1',
      device: actor?.device || (null as any),
    }));
  }

  @Get('dashboard')
  async dashboard(@Req() request: any) {
    const isSuperAdmin = this.requestUser(request).role === 'super_admin';
    const coordinators = isSuperAdmin
      ? await this.userRepo.manager.getRepository(Coordinator).find({ where: { status: Not('deleted') }, select: ['id', 'createdAt', 'status'] }) : [];
    const callRepo = this.userRepo.manager.getRepository(VideoCall);
    const [totalUsers, onlineUsers, pendingReports, users, calls, reports, recharges, coinsInWallets] = await Promise.all([
      this.userRepo.count({ where: { role: 'user' } }),
      this.userRepo.count({ where: { role: 'user', isOnline: true } }),
      this.contactRepo.count({ where: { status: 'open' } }),
      this.userRepo.find({ where: { role: 'user' }, select: ['createdAt', 'isGuest'] }),
      callRepo.find({ select: ['createdAt', 'status'] }),
      this.contactRepo.find({ select: ['createdAt', 'status'] }),
      this.walletRecharges(),
      this.userRepo.createQueryBuilder('user').select('COALESCE(SUM(user.coinBalance), 0)', 'total').where("user.role = 'user'").getRawOne(),
    ]);
    const now = Date.now();
    const currentStart = now - 30 * 86400000;
    const previousStart = now - 60 * 86400000;
    const inPeriod = (date: Date, start: number, end: number) => { const t = new Date(date).getTime(); return t >= start && t < end; };
    const countPeriod = <T extends { createdAt: Date }>(rows: T[], start: number, end: number) => rows.filter((row) => inPeriod(row.createdAt, start, end)).length;
    const revenueIn = (start: number, end: number) => recharges.filter((row) => inPeriod(row.createdAt, start, end)).reduce((sum, row) => sum + row.amount, 0);
    const totalRevenue = recharges.reduce((sum, row) => sum + row.amount, 0);
    const payingUsers = new Set(recharges.map((row) => row.userId)).size;
    const guests = users.filter((user) => user.isGuest);

    const monthly: Record<string, { m: string; users: number; calls: number }> = {};
    const ensureMonth = (date: Date) => {
      const key = new Date(date).toLocaleString('en-US', { month: 'short' });
      monthly[key] ||= { m: key, users: 0, calls: 0 };
      return monthly[key];
    };
    users.forEach((user) => { ensureMonth(user.createdAt).users += 1; });
    calls.forEach((call) => { ensureMonth(call.createdAt).calls += 1; });
    const coordinatorStats = isSuperAdmin ? [
      { label: 'Coordinator-created Users', value: String(await this.userRepo.countBy({ createdByCoordinatorId: Not(IsNull()) })), delta: 'Live DB' },
      { label: 'Registered Coordinators', value: String(coordinators.length), delta: 'Live DB' },
    ] : [];

    return {
      stats: [
        ...coordinatorStats,
        { label: 'Total Users', value: String(totalUsers), delta: this.periodDelta(countPeriod(users, currentStart, now), countPeriod(users, previousStart, currentStart)) },
        { label: 'Guest IDs', value: String(guests.length), delta: this.periodDelta(countPeriod(guests, currentStart, now), countPeriod(guests, previousStart, currentStart)) },
        { label: 'Permanent Users', value: String(totalUsers - guests.length), delta: 'Live DB' },
        { label: 'Online Now', value: String(onlineUsers), delta: 'Live' },
        { label: 'Calls', value: String(calls.length), delta: this.periodDelta(countPeriod(calls, currentStart, now), countPeriod(calls, previousStart, currentStart)) },
        { label: 'Wallet Revenue', value: `\u20B9${totalRevenue.toLocaleString('en-IN')}`, delta: this.periodDelta(revenueIn(currentStart, now), revenueIn(previousStart, currentStart)) },
        { label: 'Paying Users', value: String(payingUsers), delta: 'Live DB' },
        { label: 'Coins in Wallets', value: Number(coinsInWallets?.total || 0).toLocaleString('en-IN'), delta: 'Live DB' },
        { label: 'Pending Reports', value: String(pendingReports), delta: this.periodDelta(countPeriod(reports, currentStart, now), countPeriod(reports, previousStart, currentStart)) },
      ],
      growth: Object.values(monthly),
    };
  }

  @Get('coordinators')
  @Roles('admin', 'super_admin')
  coordinators(@Query('search') search?: string, @Query('page') page?: string, @Query('limit') limit?: string) {
    return this.adminAccounts.coordinators(search, page, limit);
  }

  @Get('accounts')
  @Roles('super_admin')
  accounts(@Query('search') search?: string, @Query('status') status?: string, @Query('page') page?: string, @Query('limit') limit?: string) {
    return this.adminAccounts.accounts(search, status, page, limit);
  }

  @Get('coordinators/:id')
  @Roles('admin', 'super_admin')
  coordinatorDetails(@Param('id', ParseUUIDPipe) id: string, @Query('page') page?: string, @Query('limit') limit?: string) {
    return this.adminAccounts.coordinatorDetails(id, page, limit);
  }

  @Patch('coordinators/:id/status')
  @Roles('admin', 'super_admin')
  coordinatorStatus(@Param('id', ParseUUIDPipe) id: string, @Body() body: AdminCoordinatorStatusDto, @Req() request: any) {
    return this.adminAccounts.manageCoordinator(id, body.status, this.requestUser(request).userId);
  }

  @Delete('coordinators/:id')
  @Roles('admin', 'super_admin')
  deleteCoordinator(@Param('id', ParseUUIDPipe) id: string, @Req() request: any) {
    return this.adminAccounts.manageCoordinator(id, 'deleted', this.requestUser(request).userId);
  }

  @Get('users')
  @Roles('admin', 'super_admin', 'sales', 'support')
  async users(
    @Req() request: any,
    @Query('search') search?: string,
    @Query('page') pageValue?: string,
    @Query('limit') limitValue?: string,
    @Query('filter') filter?: string,
    @Query('gender') gender?: string,
  ) {
    const actor = this.requestUser(request);
    const page = Math.max(1, Number.parseInt(pageValue || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(limitValue || '100', 10) || 100));
    const query = this.userRepo.createQueryBuilder('user')
      .select([
        'user.id', 'user.name', 'user.email', 'user.phone', 'user.role', 'user.plan',
        'user.gender',
        'user.city', 'user.lastSeen', 'user.updatedAt', 'user.createdAt',
        'user.isVerified', 'user.status', 'user.createdByCoordinatorId', 'user.isGuest',
      ])
      .orderBy('user.createdAt', 'DESC');

    if (filter?.trim().toLowerCase() === 'premium') {
      query
        .andWhere('user.plan IN (:...paidPlans)', { paidPlans: ['gold', 'platinum'] })
        .andWhere('(user.planExpiresAt IS NULL OR user.planExpiresAt > :premiumNow)', { premiumNow: new Date() });
    }

    const genderKey = gender?.trim().toLowerCase();
    if (genderKey === 'male' || genderKey === 'female') {
      const genders = genderKey === 'male'
        ? ['male', 'man', 'men', 'boy', 'm']
        : ['female', 'woman', 'women', 'girl', 'ladies', 'f'];
      query.andWhere('LOWER(TRIM(user.gender)) IN (:...genders)', { genders });
    }
    const term = search?.trim().toLowerCase();
    if (term) {
      query.andWhere(`(
        LOWER(user.id) LIKE :term OR
        LOWER(user.name) LIKE :term OR
        LOWER(user.email) LIKE :term
        ${actor.role === 'super_admin' ? 'OR EXISTS (SELECT 1 FROM agents registrationCoordinator WHERE registrationCoordinator.id = user.createdByCoordinatorId AND (LOWER(registrationCoordinator.name) LIKE :term OR LOWER(registrationCoordinator.email) LIKE :term))' : ''}
        ${actor.role === 'super_admin' ? 'OR user.signupIp = :ipTerm OR user.lastLoginIp = :ipTerm' : ''}
      )`, { term: `%${term}%`, ipTerm: term });
    }

    const [users, total] = await query.skip((page - 1) * limit).take(limit).getManyAndCount();
    const origins = actor.role === 'super_admin' ? await this.creationOrigins(users) : new Map();
    return {
      total,
      page,
      limit,
      hasMore: page * limit < total,
      users: users.map((user) => ({
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone || '',
        gender: user.gender || '',
        ...(actor.role === 'super_admin' || actor.role === 'admin' ? { role: user.role } : {}),
        plan: user.plan,
        account: user.plan === 'platinum' ? 'Diamond' : user.plan === 'gold' ? 'Gold' : 'Free',
        city: user.city || 'Unknown',
        joined: user.createdAt,
        lastActive: user.lastSeen || user.updatedAt,
        isVerified: user.isVerified,
        isGuest: Boolean(user.isGuest),
        status: this.statusLabel(user.status),
        ...origins.get(user.id),
      })),
    };
  }

  @Post('users')
  @Roles('admin', 'super_admin')
  async createUser(@Body() body: CreatePlatformUserDto) {
    const existing = await this.userRepo.findOne({ where: { email: body.email } });
    if (existing) return { message: 'A user with this email already exists.', user: existing };

    const role = 'user';
    const password = await bcrypt.hash(body.password, 12);
    const user = await this.userRepo.save(this.userRepo.create({
      name: body.name,
      email: body.email,
      password,
      role,
      plan: role === 'user' ? 'free' : 'platinum',
      status: 'active',
      isVerified: role !== 'user',
      onboardingCompleted: role !== 'user',
    }));
    await this.audit('Users', 'Create', `Created ${role} account ${user.email}`);
    const { password: _, ...safe } = user as any;
    return { user: safe };
  }

  @Get('users/:id')
  @Roles('admin', 'super_admin', 'sales', 'support')
  async getUserDetails(@Param('id') id: string, @Req() request: any) {
    const user = await this.userRepo.findOne({ where: { id } });
    if (!user) throw new NotFoundException('User not found.');
    const actor = this.requestUser(request);
    const necessary = {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone || '',
      city: user.city,
      isVerified: user.isVerified,
      plan: user.plan,
      account: 'Member',
      coinBalance: user.coinBalance ?? 0,
      earnedCoinBalance: user.earnedCoinBalance ?? 0,
      ...(actor.role === 'super_admin' || actor.role === 'admin' ? { role: user.role } : {}),
      status: this.statusLabel(user.status),
      joined: user.createdAt,
      lastActive: user.lastSeen || user.updatedAt,
    };
    return {
      user: actor.role === 'super_admin' ? {
        ...necessary,
        ...(await this.creationOrigins([user])).get(user.id),
        ...(await this.ipDetails(user.id)),
        activity: await this.userActivity.get(id),
        age: user.age,
        birthDate: user.birthDate,
        gender: user.gender,
        religion: user.religion,
        profession: user.profession,
        height: user.height,
        city: user.city,
        bio: user.bio,
        interests: user.interests || [],
        personality: user.personalityWords || [],
        hobbies: user.hobbies || [],
        avatarUrl: user.avatarUrl,
        photos: user.photos || [],
        kycMatched: user.kycMatched,
      } : necessary,
    };
  }

  @Patch('users/:id/remove-verification')
  @Roles('super_admin')
  async removeUserVerification(@Param('id') id: string, @Req() request: any) {
    const user = await this.userRepo.findOne({ where: { id } });
    if (!user) throw new NotFoundException('User not found.');
    user.isVerified = false;
    user.kycMatched = false;
    user.kycLivePhoto = null;
    user.kycMatchScore = null;
    user.kycVerifiedAt = null;
    await this.userRepo.save(user);
    void this.history.record({ id: user.id, name: user.name, email: user.email }, 'edited', actorFrom(request), { fields: ['verified badge'], details: 'Verification removed' });
    await this.audit('Users', 'Remove Verification', `Removed verification from ${user.email}`);
    return { success: true, user: { id: user.id, isVerified: false, kycMatched: false } };
  }

  @Patch('users/:id')
  @Roles('admin', 'super_admin')
  async updateUser(@Param('id') id: string, @Body() body: UpdatePlatformUserDto, @Req() request: any) {
    // Admins manage members only: staff accounts and staff roles stay with Super Admin.
    if (this.requestUser(request).role === 'admin') {
      const target = await this.userRepo.findOne({ where: { id }, select: ['id', 'role'] });
      if (target && target.role !== 'user') throw new ForbiddenException('Only Super Admin can change staff accounts.');
      if (body.role && body.role !== 'user') throw new ForbiddenException('Only Super Admin can assign staff roles.');
    }
    const user = await this.userRepo.findOne({ where: { id } });
    if (!user) throw new NotFoundException('User not found.');

    if (body.email && body.email !== user.email) {
      const existing = await this.userRepo.findOne({ where: { email: body.email } });
      if (existing && existing.id !== id) return { message: 'A user with this email already exists.', user };
    }

    if (body.photos !== undefined) {
      if (body.photos.length > 10) throw new BadRequestException('Maximum 10 profile photos allowed.');
      for (const photo of body.photos) {
        if (photo.length > 1500000 || (!user.photos?.includes(photo) && !/^(https?:\/\/\S+|\/[^\s]*|data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*)$/.test(photo))) throw new BadRequestException('Upload a valid JPG, PNG or WebP photo, or use a valid photo URL.');
      }
    }
    const before = { ...user } as Record<string, unknown>;
    const primaryPhotoChanged = body.photos !== undefined && (body.photos[0] || null) !== (user.photos?.[0] || null);
    const plan = ['free', 'gold', 'platinum'].includes(String(body.plan)) ? body.plan : undefined;
    const status = ['active', 'suspended', 'banned', 'pending_verification'].includes(String(body.status)) ? body.status : undefined;
    const role = ['user', 'admin', 'super_admin', 'sales', 'support'].includes(String(body.role)) ? body.role : undefined;

    Object.assign(user, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.email !== undefined ? { email: body.email } : {}),
      ...(body.phone !== undefined ? { phone: body.phone.trim() || null } : {}),
      ...(body.birthDate !== undefined ? { birthDate: body.birthDate ? new Date(body.birthDate) : null } : {}),
      ...(body.gender !== undefined ? { gender: body.gender } : {}),
      ...(body.religion !== undefined ? { religion: body.religion } : {}),
      ...(body.profession !== undefined ? { profession: body.profession } : {}),
      ...(body.height !== undefined ? { height: body.height } : {}),
      ...(body.city !== undefined ? { city: body.city } : {}),
      ...(body.bio !== undefined ? { bio: body.bio } : {}),
      ...(body.interests !== undefined ? { interests: body.interests } : {}),
      ...(body.hobbies !== undefined ? { hobbies: body.hobbies } : {}),
      ...(body.personality !== undefined ? { personalityWords: body.personality } : {}),
      ...(body.photos !== undefined ? { photos: body.photos } : {}),
      ...(plan ? { plan } : {}),
      ...(status ? { status } : {}),
      ...(role ? { role } : {}),
      ...(body.isVerified !== undefined ? { isVerified: body.isVerified } : {}),
    });

    if (primaryPhotoChanged) {
      user.isVerified = false; user.kycMatched = false; user.kycLivePhoto = null;
      user.kycMatchScore = null; user.kycVerifiedAt = null;
    }
    const saved = await this.userRepo.save(user);
    await this.audit('Users', 'Update', `Updated user profile ${saved.email}`);
    void this.history.record({ id: saved.id, name: saved.name, email: saved.email }, 'edited', actorFrom(request), { fields: this.history.changedFields(before, { ...saved } as Record<string, unknown>) });
    const { password: _, ...safe } = saved as any;
    return { success: true, user: safe };
  }

  @Patch('users/:id/status')
  @Roles('admin', 'super_admin', 'support')
  async updateUserStatus(@Param('id') id: string, @Body('status') status: 'active' | 'suspended' | 'banned' | 'pending_verification', @Req() request: any) {
    const actor = actorFrom(request);
    const allowedStatuses = actor.type === 'support' ? ['active', 'suspended'] : ['active', 'suspended', 'banned', 'pending_verification'];
    if (!allowedStatuses.includes(status)) throw new ForbiddenException('Support can only activate or suspend user accounts.');

    const user = await this.userRepo.findOne({ where: { id } });
    if (!user) throw new NotFoundException('User not found.');
    const previousStatus = user.status;
    user.status = status;
    await this.userRepo.save(user);
    await this.audit('Users', 'Update Status', `Updated user ${user.email} status to ${status}`);
    if (previousStatus !== status) void this.history.record({ id: user.id, name: user.name, email: user.email }, 'status', actor, { details: `${previousStatus} → ${status}` });
    return {
      success: true,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        plan: user.plan,
        status: user.status,
        isVerified: user.isVerified,
      },
    };
  }

  @Delete('users/:id')
  @Roles('admin', 'super_admin')
  async deleteUser(@Param('id') id: string, @Req() request: any) {
    const user = await this.userRepo.findOne({ where: { id } });
    if (!user) throw new NotFoundException('User not found.');
    if (this.requestUser(request).role === 'admin' && user.role !== 'user') throw new ForbiddenException('Only Super Admin can delete staff accounts.');
    const snapshot = { id: user.id, name: user.name, email: user.email };
    await this.userRepo.remove(user);
    await this.audit('Users', 'Delete', `Deleted user account ${user.email}`);
    await this.history.record(snapshot, 'deleted', actorFrom(request), { details: 'Account deleted' });
    return { success: true };
  }

  @Get('users/:id/activity')
  @Roles('admin', 'super_admin')
  async activity(@Param('id') id: string, @Query('page') page?: string) {
    if (!await this.userRepo.existsBy({ id })) throw new NotFoundException('User not found.');
    return this.userActivity.get(id, Number(page || 1));
  }


  @Get('verification')
  async verification(@Req() request: any) {
    const includePrivateMedia = this.requestUser(request).role === 'super_admin';
    const pending = await this.verificationRepo.find({
      relations: ['user'],
      order: { createdAt: 'DESC' },
      take: 50,
    });
    const kycUsers = await this.userRepo.find({
      where: { kycLivePhoto: Not(IsNull()), role: 'user' } as any,
      order: { kycVerifiedAt: 'DESC', updatedAt: 'DESC' } as any,
      take: 100,
    });
    const reviewUsers = await this.userRepo.find({
      where: [
        { role: 'user', isVerified: false, status: In(['pending_verification', 'active']) } as any,
      ],
      order: { updatedAt: 'DESC', createdAt: 'DESC' } as any,
      take: 100,
    });
    const requestedUserIds = new Set(pending.map((request) => request.userId));
    const kycUserIds = new Set(kycUsers.map((user) => user.id));

    return {
      queue: [
        ...pending.map((request) => ({
          id: request.id,
          name: request.user?.name || 'Unknown user',
          email: request.user?.email || '',
          idType: request.idType,
          priority: request.priority === 'high' ? 'High' : request.priority === 'low' ? 'Low' : 'Normal',
          status: request.status.replace('_', ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
          date: request.createdAt,
          ...(includePrivateMedia ? {
            documents: request.documents || [],
            photo: request.user?.avatarUrl || null,
            birthDate: request.user?.birthDate || null,
          } : {}),
        })),
        ...kycUsers
          .filter((user) => !requestedUserIds.has(user.id))
          .map((user) => ({
            id: `kyc-${user.id}`,
            name: user.name || 'Unknown user',
            email: user.email || '',
            idType: 'Video KYC',
            priority: user.kycMatched ? 'Normal' : 'High',
            status: user.isVerified ? 'Approved' : user.kycMatched ? 'Pending' : 'Under Review',
            date: user.kycVerifiedAt || user.updatedAt || user.createdAt,
            ...(includePrivateMedia ? {
              documents: [user.kycLivePhoto].filter(Boolean),
              photo: user.avatarUrl || user.photos?.[0] || null,
              birthDate: user.birthDate || null,
              matchScore: user.kycMatchScore,
            } : {}),
          })),
        ...reviewUsers
          .filter((user) => !requestedUserIds.has(user.id) && !kycUserIds.has(user.id))
          .map((user) => ({
            id: `user-${user.id}`,
            name: user.name || 'Unknown user',
            email: user.email || '',
            idType: user.status === 'pending_verification' ? 'Profile Verification' : 'Profile Review',
            priority: user.status === 'pending_verification' ? 'High' : 'Low',
            status: user.status === 'pending_verification' ? 'Pending' : 'Unverified',
            date: user.updatedAt || user.createdAt,
            ...(includePrivateMedia ? {
              documents: user.photos || [],
              photo: user.avatarUrl || user.photos?.[0] || null,
              birthDate: user.birthDate || null,
            } : {}),
          })),
      ],
    };
  }

  @Get('payments')
  async payments() {
    const [settings, recharges] = await Promise.all([this.callSettings(), this.walletRecharges()]);
    const packCoins = [...new Set([...settings.packs, ...recharges.map((row) => row.coins)])].sort((a, b) => a - b);
    const recent = [...recharges].reverse().slice(0, 200);
    return {
      // Coin packs (the only plan on Reelaxy): purchases and revenue per pack.
      plans: packCoins.map((coins) => {
        const sold = recharges.filter((row) => row.coins === coins);
        return {
          id: `pack-${coins}`,
          name: this.packLabel(coins),
          key: `pack-${coins}`,
          currency: 'INR',
          price: `\u20B9${coins.toLocaleString('en-IN')}`,
          rawPrice: coins,
          period: 'one-time',
          features: [],
          subscribers: sold.length,
          revenue: sold.reduce((sum, row) => sum + row.amount, 0),
          status: settings.packs.includes(coins) ? 'active' : 'retired',
        };
      }),
      transactions: recent.map((row) => ({
        id: row.id,
        user: row.user,
        plan: this.packLabel(row.coins) + (row.couponCode ? ` (coupon ${row.couponCode})` : ''),
        amount: row.amount,
        status: 'successful',
        date: new Date(row.createdAt).toISOString().split('T')[0],
        refundable: false,
      })),
    };
  }

  @Get('reports')
  async reports() {
    const open = await this.contactRepo.count({ where: { status: 'open' } });
    const reviewing = await this.contactRepo.count({ where: { status: 'reviewing' } });
    const closed = await this.contactRepo.count({ where: { status: 'closed' } });

    return {
      reports: [
        { type: 'Open', count: open },
        { type: 'Reviewing', count: reviewing },
        { type: 'Closed', count: closed },
      ],
    };
  }

  @Get('notifications')
  @Roles('admin', 'super_admin', 'sales')
  async notifications(@Req() request: any) {
    const actor = this.requestUser(request);
    const notifications = await this.notificationRepo.find({
      ...(actor.role === 'sales' ? { where: { createdByUserId: actor.userId } } : {}),
      order: { createdAt: 'DESC' },
    });
    return {
      notifications: notifications.map((notification) => this.campaignResponse(notification)),
    };
  }

  @Post('plans')
  async createPlan(@Body() body: SavePlanDto) {
    const key = body.displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    const plan = await this.planRepo.save(this.planRepo.create({
      name: key,
      displayName: body.displayName,
      price: Number(body.price || 0).toFixed(2),
      features: body.features || [],
      status: body.status === 'inactive' ? 'inactive' : 'active',
      sortOrder: await this.planRepo.count() + 1,
    }));
    await this.audit('Admin', 'Plan created', `Created subscription plan ${plan.displayName}`);
    return plan;
  }

  @Patch('plans/:id')
  async updatePlan(@Param('id') id: string, @Body() body: SavePlanDto) {
    const plan = await this.planRepo.findOne({ where: { id } });
    if (!plan) throw new NotFoundException('Plan not found.');
    plan.displayName = body.displayName;
    plan.price = Number(body.price || 0).toFixed(2);
    plan.features = body.features || plan.features;
    plan.status = body.status === 'inactive' ? 'inactive' : 'active';
    await this.planRepo.save(plan);
    await this.audit('Admin', 'Plan updated', `Updated subscription plan ${plan.displayName}`);
    return plan;
  }

  @Post('notifications')
  @Roles('admin', 'super_admin', 'sales')
  async createNotification(@Body() body: CreateNotificationDto, @Req() request: any) {
    const actor = this.requestUser(request);
    const startsAt = body.startsAt ? new Date(body.startsAt) : null;
    const endsAt = body.endsAt ? new Date(body.endsAt) : null;
    this.validateCampaignDates(startsAt, endsAt);
    const activateNow = (actor.role === 'admin' || actor.role === 'super_admin') && body.status === 'active';
    const now = new Date();
    const notification = await this.notificationRepo.save(this.notificationRepo.create({
      campaign: body.campaign || 'Untitled campaign',
      type: body.type || 'In-app',
      audience: body.audience || 'All users',
      description: body.description,
      discountPercent: body.discountPercent ?? null,
      ctaLabel: body.ctaLabel?.trim() || 'View offer',
      ctaUrl: body.ctaUrl?.trim() || '/user/premium',
      placement: 'user_dashboard',
      status: activateNow ? 'active' : 'draft',
      createdByUserId: actor.userId,
      createdByRole: actor.role,
      approvedByUserId: activateNow ? actor.userId : null,
      approvedAt: activateNow ? now : null,
      startsAt,
      endsAt,
    }));
    await this.audit('Campaigns', 'Create', `${actor.role} created campaign ${notification.campaign}`);
    return this.campaignResponse(notification);
  }

  @Patch('notifications/:id')
  @Roles('admin', 'super_admin', 'sales')
  async updateNotification(@Param('id') id: string, @Body() body: UpdateNotificationDto, @Req() request: any) {
    const actor = this.requestUser(request);
    const notification = await this.notificationRepo.findOne({ where: { id } });
    if (!notification) throw new NotFoundException('Campaign not found.');
    if (!this.canAccessCampaign(notification, actor)) throw new ForbiddenException('You cannot edit this campaign.');
    if (actor.role === 'sales' && !['draft', 'rejected'].includes(notification.status)) {
      throw new ForbiddenException('Sales can edit only draft or rejected campaigns.');
    }
    const startsAt = body.startsAt !== undefined ? (body.startsAt ? new Date(body.startsAt) : null) : notification.startsAt;
    const endsAt = body.endsAt !== undefined ? (body.endsAt ? new Date(body.endsAt) : null) : notification.endsAt;
    this.validateCampaignDates(startsAt, endsAt);
    Object.assign(notification, {
      ...(body.campaign !== undefined ? { campaign: body.campaign.trim() } : {}),
      ...(body.audience !== undefined ? { audience: body.audience.trim() } : {}),
      ...(body.description !== undefined ? { description: body.description.trim() } : {}),
      ...(body.discountPercent !== undefined ? { discountPercent: body.discountPercent } : {}),
      ...(body.ctaLabel !== undefined ? { ctaLabel: body.ctaLabel.trim() } : {}),
      ...(body.ctaUrl !== undefined ? { ctaUrl: body.ctaUrl.trim() } : {}),
      ...(body.startsAt !== undefined ? { startsAt } : {}),
      ...(body.endsAt !== undefined ? { endsAt } : {}),
      ...(notification.status === 'rejected' ? {
        status: 'draft' as NotificationStatus,
        rejectedAt: null,
        rejectionReason: null,
      } : {}),
    });
    const saved = await this.notificationRepo.save(notification);
    await this.audit('Campaigns', 'Update', `${actor.role} updated campaign ${saved.campaign}`);
    return this.campaignResponse(saved);
  }

  @Post('notifications/:id/submit')
  @Roles('admin', 'super_admin', 'sales')
  async submitNotification(@Param('id') id: string, @Req() request: any) {
    const actor = this.requestUser(request);
    const notification = await this.notificationRepo.findOne({ where: { id } });
    if (!notification) throw new NotFoundException('Campaign not found.');
    if (!this.canAccessCampaign(notification, actor)) throw new ForbiddenException('You cannot submit this campaign.');
    if (!['draft', 'rejected'].includes(notification.status)) {
      throw new BadRequestException('Only draft or rejected campaigns can be submitted.');
    }
    notification.status = 'pending_approval';
    notification.submittedAt = new Date();
    notification.rejectedAt = null;
    notification.rejectionReason = null;
    const saved = await this.notificationRepo.save(notification);
    await this.audit('Campaigns', 'Submit', `${actor.role} submitted campaign ${saved.campaign} for approval`);
    return this.campaignResponse(saved);
  }

  @Post('notifications/:id/approve')
  @Roles('admin', 'super_admin')
  async approveNotification(@Param('id') id: string, @Req() request: any) {
    const actor = this.requestUser(request);
    const notification = await this.notificationRepo.findOne({ where: { id } });
    if (!notification) throw new NotFoundException('Campaign not found.');
    if (!['pending_approval', 'draft'].includes(notification.status)) {
      throw new BadRequestException('Only submitted or admin-created draft campaigns can be approved.');
    }
    notification.status = 'active';
    notification.approvedByUserId = actor.userId;
    notification.approvedAt = new Date();
    notification.rejectedAt = null;
    notification.rejectionReason = null;
    const saved = await this.notificationRepo.save(notification);
    await this.audit('Campaigns', 'Approve', `${actor.role} approved campaign ${saved.campaign}`);
    return this.campaignResponse(saved);
  }

  @Post('notifications/:id/reject')
  @Roles('admin', 'super_admin')
  async rejectNotification(@Param('id') id: string, @Body() body: RejectNotificationDto, @Req() request: any) {
    const actor = this.requestUser(request);
    const notification = await this.notificationRepo.findOne({ where: { id } });
    if (!notification) throw new NotFoundException('Campaign not found.');
    if (notification.status !== 'pending_approval') throw new BadRequestException('Only submitted campaigns can be rejected.');
    notification.status = 'rejected';
    notification.rejectionReason = body.reason.trim();
    notification.rejectedAt = new Date();
    notification.approvedByUserId = null;
    notification.approvedAt = null;
    const saved = await this.notificationRepo.save(notification);
    await this.audit('Campaigns', 'Reject', `${actor.role} rejected campaign ${saved.campaign}`);
    return this.campaignResponse(saved);
  }

  @Patch('notifications/:id/status')
  @Roles('admin', 'super_admin')
  async updateNotificationStatus(@Param('id') id: string, @Body('status') status: NotificationStatus) {
    const allowed: NotificationStatus[] = ['active', 'paused', 'expired'];
    if (!allowed.includes(status)) throw new BadRequestException('Unsupported campaign status change.');
    const notification = await this.notificationRepo.findOne({ where: { id } });
    if (!notification) throw new NotFoundException('Campaign not found.');
    notification.status = status;
    await this.notificationRepo.save(notification);
    await this.audit('Campaigns', 'Status', `Changed ${notification.campaign} to ${status}`);
    return this.campaignResponse(notification);
  }

  @Delete('notifications/:id')
  @Roles('admin', 'super_admin', 'sales')
  async deleteNotification(@Param('id') id: string, @Req() request: any) {
    const actor = this.requestUser(request);
    const notification = await this.notificationRepo.findOne({ where: { id } });
    if (!notification) return { deleted: true };
    if (!this.canAccessCampaign(notification, actor)) throw new ForbiddenException('You cannot delete this campaign.');
    if (actor.role === 'sales' && !['draft', 'rejected'].includes(notification.status)) {
      throw new ForbiddenException('Sales can delete only draft or rejected campaigns.');
    }
    await this.notificationRepo.remove(notification);
    await this.audit('Campaigns', 'Delete', `${actor.role} deleted campaign ${notification.campaign}`);
    return { deleted: true };
  }

  @Get('campaigns/active')
  @Roles('user')
  async activeUserCampaigns(@Req() request: any) {
    const user = await this.userRepo.findOne({ where: { id: this.requestUser(request).userId } });
    if (!user) throw new NotFoundException('User not found.');
    const now = new Date();
    const campaigns = await this.notificationRepo.find({
      where: { status: 'active' },
      order: { approvedAt: 'DESC', createdAt: 'DESC' },
      take: 100,
    });
    return {
      campaigns: campaigns
        .filter((campaign) => (!campaign.startsAt || campaign.startsAt <= now)
          && (!campaign.endsAt || campaign.endsAt >= now)
          && this.audienceMatches(campaign.audience, user))
        .slice(0, 10)
        .map((campaign) => ({
          id: campaign.id,
          title: campaign.campaign,
          description: campaign.description,
          discountPercent: campaign.discountPercent,
          ctaLabel: campaign.ctaLabel,
          ctaUrl: campaign.ctaUrl,
          startsAt: campaign.startsAt,
          endsAt: campaign.endsAt,
        })),
    };
  }

  @Post('campaigns/:id/impression')
  @Roles('user')
  async recordCampaignImpression(@Param('id') id: string, @Req() request: any) {
    await this.visibleCampaignForUser(id, request);
    await this.notificationRepo.increment({ id }, 'impressions', 1);
    return { recorded: true };
  }

  @Post('campaigns/:id/click')
  @Roles('user')
  async recordCampaignClick(@Param('id') id: string, @Req() request: any) {
    await this.visibleCampaignForUser(id, request);
    await this.notificationRepo.increment({ id }, 'clicks', 1);
    return { recorded: true };
  }

  @Post('campaigns/:id/dismiss')
  @Roles('user')
  async recordCampaignDismiss(@Param('id') id: string, @Req() request: any) {
    await this.visibleCampaignForUser(id, request);
    await this.notificationRepo.increment({ id }, 'dismissals', 1);
    return { recorded: true };
  }

  @Get('security')
  @Roles('super_admin')
  async security() {
    const now = new Date();
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 6);
    const logs = await this.auditRepo
      .createQueryBuilder('log')
      .where('log.createdAt >= :start', { start })
      .orderBy('log.createdAt', 'ASC')
      .getMany();
    const weekly = Array.from({ length: 7 }, (_, offset) => {
      const date = new Date(start);
      date.setDate(start.getDate() + offset);
      return {
        key: date.toISOString().slice(0, 10),
        day: date.toLocaleDateString('en-US', { weekday: 'short' }),
        success: 0,
        failed: 0,
      };
    });
    const byDate = new Map(weekly.map((row) => [row.key, row]));
    for (const log of logs) {
      const row = byDate.get(log.createdAt.toISOString().slice(0, 10));
      if (!row || log.module !== 'Authentication') continue;
      if (log.action.toLowerCase() === 'failed') row.failed += 1;
      else if (log.loginAt) row.success += 1;
    }
    const activeCutoff = new Date(now.getTime() - 2 * 60 * 1000);
    const activeSessions = await this.auditRepo
      .createQueryBuilder('log')
      .where('log.module = :module', { module: 'Authentication' })
      .andWhere('log.loginAt IS NOT NULL')
      .andWhere('log.logoutAt IS NULL')
      .andWhere('log.lastActivityAt >= :activeCutoff', { activeCutoff })
      .getCount();
    const successfulLogins = weekly.reduce((total, row) => total + row.success, 0);
    const failedLogins = weekly.reduce((total, row) => total + row.failed, 0);
    const blockedAccounts = await this.userRepo.count({ where: { status: 'banned' } });
    return {
      loginActivity: weekly.map(({ day, success, failed }) => ({ day, success, failed })),
      loginAttempts: successfulLogins + failedLogins,
      failedLogins,
      activeSessions,
      blockedAccounts,
    };
  }

  @Get('settings')
  @Roles('super_admin')
  async settings() {
    const setting = await this.settingRepo.findOne({ where: { key: 'platform_flags' } });
    const value = (setting?.value || {}) as Record<string, boolean>;
    return {
      settings: {
        maintenanceMode: value.maintenanceMode ?? false,
        userRegistrations: value.userRegistrations ?? true,
        matchingSystem: value.matchingSystem ?? true,
        premiumMemberships: value.premiumMemberships ?? true,
        chatEmoji: value.chatEmoji ?? true,
        heroVideo: value.heroVideo ?? true,
      },
    };
  }

  @Patch('settings')
  @Roles('super_admin')
  async updateSettings(@Body() settings: Record<string, boolean>) {
    await this.settingRepo.save(this.settingRepo.create({ key: 'platform_flags', value: settings }));
    await this.audit('Settings', 'Update', 'Updated platform settings');
    return { settings };
  }

  @Get('roles')
  @Roles('super_admin')
  async roles() {
    const users = await this.userRepo.find({ select: ['role'] });
    const roles = (await this.roleRepo.find({ order: { role: 'ASC' } })).filter((role) => {
      const key = role.role.trim().toLowerCase().replace(/[\s-]+/g, '_');
      return key !== 'data_entry' && key !== 'finance' && key !== 'marketing';
    });
    const counts = users.reduce<Record<string, number>>((acc, user) => {
      acc[user.role] = (acc[user.role] || 0) + 1;
      return acc;
    }, {});

    return {
      roles: roles.map((role) => {
        const key = role.role.toLowerCase().replace(/ /g, '_');
        return {
          role: role.role,
          assignedUsers: counts[key] || 0,
          permissions: role.permissions,
          status: role.status,
        };
      }),
    };
  }

  @Post('roles')
  @Roles('super_admin')
  async createRole(@Body() body: CreateRoleDto) {
    const roleKey = body.role.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (roleKey === 'data_entry' || roleKey === 'finance' || roleKey === 'marketing') {
      throw new BadRequestException('This role is no longer available.');
    }
    const role = await this.roleRepo.save(this.roleRepo.create({
      role: body.role,
      permissions: body.permissions ?? 1,
      status: body.status || 'Active',
    }));
    await this.audit('Roles', 'Create', `Created role ${role.role}`);
    return role;
  }

  @Patch('roles/:id')
  @Roles('super_admin')
  async updateRole(@Param('id') id: string, @Body() body: Partial<PlatformRole>) {
    const role = await this.roleRepo.findOne({ where: { id } });
    if (!role) return { message: 'Role not found.' };
    if (body.role) {
      const roleKey = body.role.trim().toLowerCase().replace(/[\s-]+/g, '_');
      if (roleKey === 'data_entry' || roleKey === 'finance' || roleKey === 'marketing') {
        throw new BadRequestException('This role is no longer available.');
      }
    }
    Object.assign(role, {
      ...(body.role !== undefined ? { role: body.role } : {}),
      ...(body.permissions !== undefined ? { permissions: body.permissions } : {}),
      ...(body.status !== undefined ? { status: body.status } : {}),
    });
    await this.roleRepo.save(role);
    await this.audit('Roles', 'Update', `Updated role ${role.role}`);
    return role;
  }

  @Patch('verification/:id/status')
  async updateVerification(@Param('id') id: string, @Body('status') status: VerificationStatus) {
    if (id.startsWith('user-')) {
      const userId = id.replace(/^user-/, '');
      const user = await this.userRepo.findOne({ where: { id: userId } });
      if (!user) return { message: 'Verification user not found.' };
      await this.userRepo.update(userId, {
        isVerified: status === 'approved',
        status: status === 'rejected' ? 'pending_verification' : 'active',
      } as any);
      await this.audit('Verification', 'Update', `Profile verification ${userId} marked ${status}`);
      return { id, userId, status };
    }

    if (id.startsWith('kyc-')) {
      const userId = id.replace(/^kyc-/, '');
      const user = await this.userRepo.findOne({ where: { id: userId } });
      if (!user) return { message: 'KYC user not found.' };
      await this.userRepo.update(userId, {
        isVerified: status === 'approved',
        ...(status === 'approved' ? { kycVerifiedAt: user.kycVerifiedAt || new Date() } : {}),
        ...(status === 'rejected' ? {
          kycLivePhoto: null,
          kycMatched: false,
          kycMatchScore: null,
          kycVerifiedAt: null,
        } : {}),
      } as any);
      await this.audit('Verification', 'Update', `Video KYC ${userId} marked ${status}`);
      return { id, userId, status };
    }

    const request = await this.verificationRepo.findOne({ where: { id }, relations: ['user'] });
    if (!request) return { message: 'Verification request not found.' };
    request.status = status;
    await this.verificationRepo.save(request);
    if (status === 'approved' || status === 'rejected') {
      await this.userRepo.update(request.userId, { isVerified: status === 'approved' });
    }
    await this.audit('Verification', 'Update', `Verification ${id} marked ${status}`);
    return request;
  }

  @Get('sales/overview')
  @Roles('sales', 'admin', 'super_admin')
  async salesOverview() {
    const [recharges, users] = await Promise.all([
      this.walletRecharges(),
      this.userRepo.find({ where: { role: 'user' }, select: ['id', 'createdAt'] }),
    ]);
    const now = Date.now();
    const currentStart = now - 30 * 86400000;
    const previousStart = now - 60 * 86400000;
    const inPeriod = (date: Date, start: number, end: number) => { const t = new Date(date).getTime(); return t >= start && t < end; };
    const revenueIn = (start: number, end: number) => recharges.filter((r) => inPeriod(r.createdAt, start, end)).reduce((sum, r) => sum + r.amount, 0);
    const buyersIn = (start: number, end: number) => new Set(recharges.filter((r) => inPeriod(r.createdAt, start, end)).map((r) => r.userId)).size;
    const perUser = recharges.reduce<Record<string, number>>((acc, r) => { if (r.userId) acc[r.userId] = (acc[r.userId] || 0) + 1; return acc; }, {});
    const payingUsers = Object.keys(perUser).length;
    const repeatBuyers = Object.values(perUser).filter((n) => n > 1).length;
    const delta = (a: number, b: number) => Number(this.periodDelta(a, b).replace('%', '')) || 0;
    const revenueData: Record<string, { day: string; revenue: number; signups: number }> = {};
    recharges.forEach((r) => { const day = this.dayKey(r.createdAt); revenueData[day] ||= { day, revenue: 0, signups: 0 }; revenueData[day].revenue += r.amount; });
    users.forEach((u) => { const day = this.dayKey(u.createdAt); revenueData[day] ||= { day, revenue: 0, signups: 0 }; revenueData[day].signups += 1; });
    const packSplit = Object.entries(recharges.reduce<Record<string, number>>((acc, r) => { const k = this.packLabel(r.coins); acc[k] = (acc[k] || 0) + 1; return acc; }, {}))
      .map(([name, value]) => ({ name, value }));
    return {
      kpis: [
        { label: 'Wallet Revenue (30d)', value: `\u20B9${revenueIn(currentStart, now).toLocaleString('en-IN')}`, delta: delta(revenueIn(currentStart, now), revenueIn(previousStart, currentStart)) },
        { label: 'Buyers (30d)', value: String(buyersIn(currentStart, now)), delta: delta(buyersIn(currentStart, now), buyersIn(previousStart, currentStart)) },
        { label: 'Repeat Buyers', value: payingUsers ? `${((repeatBuyers / payingUsers) * 100).toFixed(1)}%` : '\u2014', delta: 0 },
        { label: 'Paying Users', value: users.length ? `${((payingUsers / users.length) * 100).toFixed(1)}%` : '0%', delta: 0 },
      ],
      revenueData: Object.values(revenueData).sort((a, b) => a.day.localeCompare(b.day)),
      planSplit: packSplit,
      recentUpgrades: [...recharges].reverse().slice(0, 5).map((r) => ({
        name: r.user,
        plan: this.packLabel(r.coins),
        amt: `\u20B9${r.amount.toLocaleString('en-IN')}`,
        t: new Date(r.createdAt).toLocaleString(),
      })),
    };
  }

  @Get('sales/retention')
  @Roles('sales', 'admin', 'super_admin')
  async salesRetention() {
    const [users, recharges] = await Promise.all([
      this.userRepo.find({ where: { role: 'user' }, select: ['id', 'status', 'isVerified'] }),
      this.walletRecharges(),
    ]);
    const perUser = recharges.reduce<Record<string, number>>((acc, r) => { if (r.userId) acc[r.userId] = (acc[r.userId] || 0) + 1; return acc; }, {});
    const segments = [
      { key: 'none', label: 'No recharge yet', test: (n: number) => n === 0 },
      { key: 'once', label: 'Recharged once', test: (n: number) => n === 1 },
      { key: 'repeat', label: 'Repeat buyers', test: (n: number) => n > 1 },
    ].map(({ key, label, test }) => {
      const members = users.filter((user) => test(perUser[user.id] || 0));
      return {
        key, label,
        total: members.length,
        active: members.filter((user) => String(user.status || '').toLowerCase() === 'active').length,
        verified: members.filter((user) => Boolean(user.isVerified)).length,
      };
    });
    const paying = segments.filter((s) => s.key !== 'none');
    return {
      totalUsers: users.length,
      premiumUsers: paying.reduce((sum, s) => sum + s.total, 0),
      activePremium: paying.reduce((sum, s) => sum + s.active, 0),
      plans: segments,
    };
  }
  @Get('sales/trends')
  @Roles('sales', 'admin', 'super_admin')
  async salesTrends() {
    // Wallet recharges are Reelaxy's only sales.
    const successful = (await this.walletRecharges()).map((row) => ({ amount: row.amount, createdAt: new Date(row.createdAt) }));
    const now = new Date();
    const monthKey = (date: Date) => date.toLocaleString('en-US', { month: 'short' });
    const weekOfMonth = (date: Date) => `W${Math.ceil(date.getDate() / 7)}`;
    const sameDay = (date: Date) => date.toDateString() === now.toDateString();
    const sameMonth = (date: Date) => date.getMonth() === now.getMonth() && date.getFullYear() === now.getFullYear();

    const monthly = Object.values(successful.reduce<Record<string, { m: string; sales: number; growth: number }>>((acc, payment) => {
      const key = monthKey(payment.createdAt);
      acc[key] ||= { m: key, sales: 0, growth: 0 };
      acc[key].sales += Number(payment.amount);
      return acc;
    }, {})).map((row, index, rows) => ({
      ...row,
      growth: index > 0 && rows[index - 1].sales > 0 ? Number((((row.sales - rows[index - 1].sales) / rows[index - 1].sales) * 100).toFixed(1)) : 0,
    }));

    const weekly = Object.values(successful.filter((payment) => sameMonth(payment.createdAt)).reduce<Record<string, { w: string; sales: number }>>((acc, payment) => {
      const key = weekOfMonth(payment.createdAt);
      acc[key] ||= { w: key, sales: 0 };
      acc[key].sales += Number(payment.amount);
      return acc;
    }, {}));

    const todaySales = successful.filter((payment) => sameDay(payment.createdAt)).reduce((sum, payment) => sum + Number(payment.amount), 0);
    const weekSales = successful.filter((payment) => sameMonth(payment.createdAt) && weekOfMonth(payment.createdAt) === weekOfMonth(now)).reduce((sum, payment) => sum + Number(payment.amount), 0);
    const monthSales = successful.filter((payment) => sameMonth(payment.createdAt)).reduce((sum, payment) => sum + Number(payment.amount), 0);

    return {
      kpis: {
        todaySales,
        weekSales,
        monthSales,
        threeMonthGrowth: monthly.slice(-3).reduce((sum, row) => sum + row.growth, 0),
      },
      monthly,
      weekly,
    };
  }

  @Get('sales/plans')
  @Roles('sales', 'admin', 'super_admin')
  async salesPlans() {
    const [settings, recharges, users] = await Promise.all([
      this.callSettings(),
      this.walletRecharges(),
      this.userRepo.find({ where: { role: 'user' }, select: ['city'] }),
    ]);
    const minutes = (coins: number, rate: number) => (rate > 0 ? Math.floor(coins / rate) : 0);
    return {
      plans: settings.packs.map((coins) => {
        const sold = recharges.filter((row) => row.coins === coins);
        return {
          id: `pack-${coins}`,
          key: `pack-${coins}`,
          name: this.packLabel(coins),
          price: coins,
          currency: 'INR',
          features: [
            `~${minutes(coins, settings.videoRatePerMinute)} min video or ~${minutes(coins, settings.audioRatePerMinute)} min audio`,
            `${sold.length} purchases \u00B7 \u20B9${sold.reduce((sum, row) => sum + row.amount, 0).toLocaleString('en-IN')} revenue`,
          ],
          status: 'active',
          subscribers: sold.length,
        };
      }),
      topMarkets: Object.entries(users.reduce<Record<string, number>>((acc, user) => {
        const city = user.city || 'Unknown';
        acc[city] = (acc[city] || 0) + 1;
        return acc;
      }, {})).map(([city, value]) => ({ city, value })).sort((a, b) => b.value - a.value).slice(0, 8),
    };
  }

  @Patch('payments/:id/refund')
  async refundPayment(@Param('id') id: string) {
    const payment = await this.paymentRepo.findOne({ where: { id }, relations: ['user'] });
    if (!payment) throw new NotFoundException('Payment not found.');
    payment.status = 'refunded';
    await this.paymentRepo.save(payment);
    await this.audit('Admin', 'Refund', `Refunded payment ${id}`);
    return payment;
  }

  @Get('logs')
  @Roles('super_admin')
  async logs() {
    const logs = await this.auditRepo.find({ order: { createdAt: 'DESC' }, take: 500 });
    const now = Date.now();
    return {
      logs: logs.map((log) => ({
        id: log.id,
        user: log.user,
        email: log.email || null,
        activity: log.activity,
        ipAddress: log.ipAddress,
        action: log.action,
        module: log.module,
        role: log.role ? String(log.role).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : log.role,
        device: log.device,
        loginAt: log.loginAt,
        lastActivityAt: log.lastActivityAt,
        logoutAt: log.logoutAt,
        durationSeconds: log.loginAt
          ? (log.durationSeconds ?? Math.max(0, Math.floor((now - new Date(log.loginAt).getTime()) / 1000)))
          : null,
        createdAt: log.createdAt,
      })),
    };
  }

  @Get('super-admin')
  @Roles('super_admin')
  async superAdmin() {
    const superAdmin = await this.userRepo.findOne({ where: { role: 'super_admin' } });
    if (!superAdmin) throw new NotFoundException('Super admin account not found. Run npm run db:setup in the backend.');
    const logs = await this.auditRepo.find({ order: { createdAt: 'DESC' }, take: 5 });
    const ipWhitelist = [...new Set(logs.map((log) => log.ipAddress).filter(Boolean))];
    const modules = [
      { name: 'Dashboard', icon: 'LayoutDashboard', route: '/super-admin', access: true, actions: [{ label: 'View', allowed: true }] },
      { name: 'Users', icon: 'Users', route: '/super-admin/users', access: true, actions: [{ label: 'Manage', allowed: true }] },
      { name: 'Verification', icon: 'ShieldCheck', route: '/super-admin/verification', access: true, actions: [{ label: 'Review', allowed: true }] },
      { name: 'Payments', icon: 'CreditCard', route: '/super-admin/payments', access: true, actions: [{ label: 'Manage', allowed: true }] },
      { name: 'Transactions', icon: 'WalletCards', route: '/super-admin/transactions', access: true, actions: [{ label: 'View', allowed: true }] },
      { name: 'Reports', icon: 'Flag', route: '/super-admin/reports', access: true, actions: [{ label: 'Moderate', allowed: true }] },
      { name: 'Campaigns', icon: 'Bell', route: '/super-admin/notifications', access: true, actions: [{ label: 'Manage', allowed: true }] },
      { name: 'Security', icon: 'Lock', route: '/super-admin/security', access: true, actions: [{ label: 'Audit', allowed: true }] },
      { name: 'Settings', icon: 'Settings', route: '/super-admin/settings', access: true, actions: [{ label: 'Configure', allowed: true }] },
      { name: 'Roles & Permissions', icon: 'KeyRound', route: '/super-admin/roles', access: true, actions: [{ label: 'Manage', allowed: true }] },
      { name: 'System Logs', icon: 'ScrollText', route: '/super-admin/logs', access: true, actions: [{ label: 'View', allowed: true }] },
      { name: 'Super Admin Profile', icon: 'User', route: '/super-admin/super-admin', access: true, actions: [{ label: 'Update', allowed: true }] },
    ];

    return {
      superAdmin: {
        profile: {
          id: superAdmin.id,
          name: superAdmin.name,
          email: superAdmin.email,
          phone: '',
          role: 'Super Admin',
          status: superAdmin.status,
          initials: this.initials(superAdmin.name),
          joinedAt: superAdmin.createdAt.toISOString().split('T')[0],
          lastLogin: logs.find((log) => log.action.toLowerCase().includes('login'))?.createdAt?.toLocaleString() || '',
          lastActive: superAdmin.lastSeen?.toLocaleString() || '',
          twoFactorEnabled: false,
          ipWhitelist,
          timezone: 'Asia/Calcutta',
          sessionTimeout: '24 hours',
        },
        accessLevel: {
          level: 'Owner',
          totalPermissions: modules.reduce((count, module) => count + module.actions.filter((action) => action.allowed).length, 0),
          modulesAccessible: modules.filter((module) => module.access).length,
          description: 'Full platform access',
        },
        modules,
        activityLog: logs.map((log) => ({
          action: log.activity,
          time: log.createdAt.toLocaleString(),
          module: log.module,
        })),
      },
    };
  }
}

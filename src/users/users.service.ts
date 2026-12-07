import { ReferralsService } from '../referrals/referrals.service';
import { DirectCallsService } from '../direct-calls/direct-calls.service';
import { normalizeLanguages } from '../common/spoken-languages';
import { findGift } from '../common/gift-catalog';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { createHmac } from 'node:crypto';
import sharp from 'sharp';
import { PayoutsService } from '../payouts/payouts.service';
import { Coordinator } from '../coordinators/coordinator.entity';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, MoreThanOrEqual, Repository } from 'typeorm';
import { isEarner } from '../common/gender';
import { User } from './user.entity';
import { MatchRelation, MatchStatus } from '../matches/match.entity';
import { ProfileView } from './profile-view.entity';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { distanceBetweenKm } from '../location/distance';
import { CoinTransaction } from './coin-transaction.entity';
import { activePlan, entitlementsFor } from '../plans/plan-entitlements';

const normalizeTags = (tags: string[]) => {
  if (!tags || !Array.isArray(tags)) return tags;
  return [...new Set(tags
    .map(t => t.trim().toLowerCase().replace(/\b\w/g, l => l.toUpperCase()))
    .filter(Boolean))];
};

import { AccountHistoryService, HistoryActor } from '../account-history/account-history.service';
@Injectable()
export class UsersService {
  readonly profileVisitorEvents = new EventEmitter();
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(MatchRelation)
    private readonly matchRepo: Repository<MatchRelation>,
    @InjectRepository(ProfileView)
    private readonly profileViewRepo: Repository<ProfileView>,
    @InjectRepository(CoinTransaction)
    private readonly coinTransactionRepo: Repository<CoinTransaction>,
    private readonly dataSource: DataSource,
    private readonly payouts: PayoutsService,
    private readonly referrals: ReferralsService,
    private readonly directCalls: DirectCallsService,
    private readonly history: AccountHistoryService,
  ) {}

  serializeUser(user: User): any {
    return {
      ...user,
      religion: user.religion,
      age: user.age,
      avatarUrl: user.avatarUrl,
      photos: user.photos || [],
      kycLivePhoto: user.kycLivePhoto,
      kycMatched: user.kycMatched,
      kycMatchScore: user.kycMatchScore,
      kycVerifiedAt: user.kycVerifiedAt,
      photosVisibleToNonMatches: true,
      interests: user.interests || [],
      spokenLanguages: user.spokenLanguages || [],
      personalityWords: user.personalityWords || [],
      personality: user.personalityWords || [],
      hobbies: user.hobbies || [],
      planBadge: entitlementsFor(user).verifiedBadge,
    };
  }

  async findById(id: string): Promise<any> {
    const user = await this.userRepo.findOne({ where: { id } });
    if (!user) throw new NotFoundException('User not found.');
    return this.serializeUser(user);
  }

  async isActiveAccount(id: string): Promise<boolean> {
    return this.userRepo.existsBy({ id, status: 'active' });
  }

  async clearAllNotifications(id: string): Promise<{ clearedAt: string }> {
    const clearedAt = new Date();
    const result = await this.userRepo.update(id, { notificationsClearedAt: clearedAt });
    if (!result.affected) throw new NotFoundException('User not found.');
    return { clearedAt: clearedAt.toISOString() };
  }

  async findProfileDetails(id: string, viewerId: string): Promise<any> {
    const [user, viewer] = await Promise.all([
      this.userRepo.findOne({ where: { id } }),
      this.userRepo.findOne({ where: { id: viewerId }, select: ['id', 'locationLatitude', 'locationLongitude'] }),
    ]);
    if (!user) throw new NotFoundException('User not found.');
    const distanceKm = user.showDistance && viewer
      ? distanceBetweenKm(viewer.locationLatitude, viewer.locationLongitude, user.locationLatitude, user.locationLongitude)
      : null;

    return {
      id: user.id,
      name: user.name,
      age: user.age,
      birthDate: user.birthDate,
      gender: user.gender,
      religion: user.religion,
      profession: user.profession,
      height: user.height,
      city: user.city,
      bio: user.bio,
      zodiac: user.zodiac,
      relationshipGoal: user.relationshipGoal,
      interests: user.interests || [],
      spokenLanguages: user.spokenLanguages || [],
      personality: user.personalityWords || [],
      hobbies: user.hobbies || [],
      avatarUrl: user.avatarUrl,
      photos: user.photos || [],
      kycMatched: user.kycMatched,
      kycMatchScore: user.kycMatchScore,
      photosVisibleToNonMatches: true,
      isVerified: user.isVerified,
      planBadge: entitlementsFor(user).verifiedBadge,
      showDistance: user.showDistance,
      distanceKm,
    };
  }

  async findAll(): Promise<User[]> {
    return this.userRepo.find({ order: { createdAt: 'DESC' } });
  }

  async update(id: string, data: UpdateProfileDto, actor: HistoryActor = { type: 'user', id }): Promise<any> {
    const existingUser = await this.userRepo.findOne({ where: { id } });
    if (!existingUser) throw new NotFoundException('User not found.');

    const sanitizedData: any = { ...data };
    // Guests cannot change gender: only a permanent account can (see /users/me/upgrade/verify).
    if (existingUser.isGuest && sanitizedData.gender !== undefined
      && String(sanitizedData.gender || '').trim().toLowerCase() !== String(existingUser.gender || '').trim().toLowerCase()) {
      throw new ForbiddenException('Make your account permanent to change your gender.');
    }
    if (sanitizedData.photos) {
      const uniquePhotos = [...new Set(sanitizedData.photos.filter(Boolean))];
      const maxPhotos = entitlementsFor(existingUser).profilePhotos;
      if (uniquePhotos.length > maxPhotos) {
        throw new BadRequestException(`Your plan allows a maximum of ${maxPhotos} profile photos. Upgrade to add more.`);
      }
      const photosChanged = JSON.stringify(existingUser.photos || []) !== JSON.stringify(uniquePhotos);
      sanitizedData.photos = uniquePhotos;
      if (photosChanged) {
        // A verified face must never remain attached to a different photo set.
        sanitizedData.kycLivePhoto = null;
        sanitizedData.kycMatched = false;
        sanitizedData.kycMatchScore = null;
        sanitizedData.kycVerifiedAt = null;
        sanitizedData.isVerified = false;
        sanitizedData.onboardingCompleted = false;
      }
    }
    if (sanitizedData.interests) {
      sanitizedData.interests = normalizeTags(sanitizedData.interests);
    }
    if (sanitizedData.spokenLanguages !== undefined) {
      sanitizedData.spokenLanguages = normalizeLanguages(sanitizedData.spokenLanguages);
    }
    if (sanitizedData.personalityWords) {
      sanitizedData.personalityWords = normalizeTags(sanitizedData.personalityWords);
    }
    if (sanitizedData.hobbies) {
      sanitizedData.hobbies = normalizeTags(sanitizedData.hobbies);
    }
    if (sanitizedData.onboardingCompleted) {
      const photos = sanitizedData.photos ?? existingUser.photos ?? [];

      // Photos are optional for men; women need at least one.
      const gender = String(sanitizedData.gender ?? existingUser.gender ?? '').trim().toLowerCase();
      const isWoman = ['female', 'woman', 'women', 'girl', 'f'].includes(gender);
      if (!photos.length && isWoman) {
        throw new BadRequestException('Add at least one profile photo before completing onboarding.');
      }
      // Video KYC is optional during onboarding. Successful KYC separately sets
      // kycMatched/isVerified, which controls the verified badge.
    }
    sanitizedData.photosVisibleToNonMatches = true;

    const changed = this.history.changedFields(existingUser as any, sanitizedData);
    // Only update fields that are part of the DTO (safe update)
    await this.userRepo.update(id, sanitizedData as any);
    if (changed.length) void this.history.record({ id, name: sanitizedData.name ?? existingUser.name, email: existingUser.email }, changed.length === 1 && changed[0] === 'photos' ? 'photos' : 'edited', actor, { fields: changed });
    // Setting a gender can complete a pending referral (the reward depends on it).
    if (sanitizedData.gender) await this.referrals.tryReward(id);
    return this.findById(id);
  }

  async remove(id: string, actor: HistoryActor): Promise<{ message: string }> {
    const user = await this.findById(id);
    await this.userRepo.delete(id);
    await this.history.record({ id, name: user.name, email: user.email }, 'deleted', actor, { details: 'Account deleted' });
    return { message: `User ${user.name} deleted.` };
  }

  async removeMe(id: string, actor: HistoryActor = { type: 'user', id }): Promise<{ message: string }> {
    const user = await this.findById(id);
    
    // TypeORM ON DELETE CASCADE will handle matches and messages automatically
    await this.userRepo.delete(id);
    await this.history.record({ id, name: user.name, email: user.email }, 'deleted', actor, { details: 'Deleted their own account' });

    return { message: `Your account and all associated data have been permanently deleted.` };
  }

  async exportMe(id: string): Promise<{ exportedAt: string; user: any }> {
    const user = await this.findById(id);
    return {
      exportedAt: new Date().toISOString(),
      user,
    };
  }

  async deactivateMe(id: string, actor: HistoryActor = { type: 'user', id }): Promise<{ message: string }> {
    const user = await this.userRepo.findOne({ where: { id } });
    if (!user) throw new NotFoundException('User not found.');
    await this.userRepo.update(id, {
      status: 'deactivated',
      isOnline: false,
      lastSeen: new Date(),
    });
    void this.history.record({ id, name: user.name, email: user.email }, 'status', actor, { details: `${user.status} → deactivated` });
    return { message: 'Your account has been deactivated. Sign in again whenever you want to reactivate it.' };
  }

  async visiblePresence(userId: string, isOnline: boolean, lastSeen?: Date) {
    const user = await this.userRepo.findOne({ where: { id: userId }, select: ['id', 'showOnlineStatus', 'status'] });
    const visible = Boolean(user?.showOnlineStatus && user.status === 'active');
    return { userId, isOnline: visible && isOnline, lastSeen: visible ? lastSeen : undefined };
  }
  async visibleOnlineUserIds(ids: string[]): Promise<string[]> {
    if (!ids.length) return [];
    const users = await this.userRepo.createQueryBuilder('user').select(['user.id'])
      .where('user.id IN (:...ids)', { ids })
      .andWhere('user.status = :status', { status: 'active' })
      .andWhere('user.showOnlineStatus = :visible', { visible: true }).getMany();
    return users.map(user => user.id);
  }

  /**
   * Nobody is connected when the server starts, so stale "online" flags left by
   * a crash or restart are cleared. Keeps the Online/Offline filter truthful.
   */
  async resetAllPresence(): Promise<void> {
    try {
      await this.userRepo.createQueryBuilder().update(User).set({ isOnline: false }).where('isOnline = :on', { on: true }).execute();
    } catch {
      // Presence is transient; never block startup on it.
    }
  }

  async updatePresence(userId: string, isOnline: boolean): Promise<void> {
    const updateData: Partial<User> = { isOnline };
    if (!isOnline) {
      updateData.lastSeen = new Date();
    }
    try {
      await this.userRepo.update(userId, updateData);
    } catch (error) {
      // The local recovered database may be read-only. Presence is transient
      // state, so it must not crash the API or WebSocket connection.
      console.warn('Presence update unavailable; continuing without persistence.', error);
    }
  }

  async recordProfileView(profileUserId: string, viewerUserId: string, detail = false): Promise<{ recorded: boolean }> {
    if (!viewerUserId || profileUserId === viewerUserId) return { recorded: false };
    if (detail && !await this.canViewVisitor(profileUserId, viewerUserId)) return { recorded: false };
    const profileExists = await this.userRepo.exist({ where: { id: profileUserId } });
    if (!profileExists) throw new NotFoundException('User not found.');

    // Store at most one view per viewer/profile pair per day. This keeps reloads
    // from inflating the insight while retaining a useful visit history.
    const since = new Date();
    since.setHours(0, 0, 0, 0);
    const alreadyRecorded = await this.profileViewRepo.findOne({
      where: { profileUserId, viewerUserId, createdAt: MoreThanOrEqual(since) },
      select: ['id', 'detailViewedAt'],
    });
    if (alreadyRecorded) {
      if (detail && !alreadyRecorded.detailViewedAt) {
        await this.profileViewRepo.update(alreadyRecorded.id, { detailViewedAt: new Date() });
        this.profileVisitorEvents.emit('changed', profileUserId);
        return { recorded: true };
      }
      return { recorded: false };
    }

    try {
      await this.profileViewRepo.save(this.profileViewRepo.create({ profileUserId, viewerUserId, detailViewedAt: detail ? new Date() : null }));
      if (detail) this.profileVisitorEvents.emit('changed', profileUserId);
      return { recorded: true };
    } catch (error) {
      console.warn('Profile-view analytics unavailable.', error);
      return { recorded: false };
    }
  }

  private async canViewVisitor(ownerId: string, visitorId: string) {
    const active = await this.userRepo.count({ where: { id: In([ownerId, visitorId]), status: 'active', role: 'user' } });
    if (active !== 2) return false;
    return !await this.matchRepo.createQueryBuilder('relation')
      .where("((relation.senderId = :ownerId AND relation.receiverId = :visitorId) OR (relation.receiverId = :ownerId AND relation.senderId = :visitorId)) AND relation.status = 'BLOCKED'", { ownerId, visitorId }).getExists();
  }

  async profileVisitors(ownerId: string, requestedOffset = 0, requestedLimit = 12) {
    const owner = await this.userRepo.findOne({ where: { id: ownerId, status: 'active' }, select: ['id', 'plan', 'planExpiresAt'] });
    if (!owner) throw new NotFoundException('Account not found.');
    // Profile visitors are free on Reelaxy (no subscription plans).
    const locked = false;
    const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.trunc(requestedOffset)) : 0;
    const limit = Number.isFinite(requestedLimit) ? Math.min(30, Math.max(1, Math.trunc(requestedLimit))) : 12;
    const rows = await this.profileViewRepo.createQueryBuilder('view')
      .innerJoin(User, 'visitor', "visitor.id = view.viewerUserId AND visitor.status = 'active' AND visitor.role = 'user'")
      .select('view.viewerUserId', 'visitorId').addSelect('MAX(view.detailViewedAt)', 'viewedAt')
      .where('view.profileUserId = :ownerId AND view.viewerUserId <> :ownerId AND view.detailViewedAt IS NOT NULL', { ownerId })
      .andWhere("NOT EXISTS (SELECT 1 FROM matches blocked WHERE ((blocked.senderId = :ownerId AND blocked.receiverId = view.viewerUserId) OR (blocked.receiverId = :ownerId AND blocked.senderId = view.viewerUserId)) AND blocked.status = 'BLOCKED')")
      .groupBy('view.viewerUserId').orderBy('viewedAt', 'DESC').addOrderBy('view.viewerUserId', 'ASC')
      .offset(offset).limit(limit + 1).getRawMany();
    const page = rows.slice(0, limit);
    const profiles = page.length ? await this.userRepo.createQueryBuilder('visitor')
      .select(['visitor.id', 'visitor.name', 'visitor.photosVisibleToNonMatches'])
      .addSelect("JSON_UNQUOTE(JSON_EXTRACT(visitor.photos, '$[0]'))", 'photo')
      .where('visitor.id IN (:...ids)', { ids: page.map(row => row.visitorId) }).getRawAndEntities() : { entities: [], raw: [] };
    const byId = new Map(profiles.entities.map((user, index) => [user.id, { user, photo: profiles.raw[index].photo }]));
    const items: { id: string; userId?: string; name?: string; photo: string | null; viewedAt: Date }[] = [];
    for (const row of page) {
      const profile = byId.get(row.visitorId);
      if (!profile) continue;
      let photo: string | null = null;
      const source = String(profile.photo || '');
      const encoded = source.match(/^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
      if (profile.user.photosVisibleToNonMatches && encoded) {
        try {
          let image = sharp(Buffer.from(encoded[1], 'base64'), { limitInputPixels: 40_000_000 }).rotate().resize(80, 80, { fit: 'cover' });
          if (locked) image = image.blur(14);
          photo = 'data:image/webp;base64,' + (await image.webp({ quality: 60 }).toBuffer()).toString('base64');
        } catch { /* Keep a neutral placeholder for unavailable images. */ }
      } else if (!locked && profile.user.photosVisibleToNonMatches && (/^https?:\/\//i.test(source) || /^\/[^/]/.test(source))) photo = source;
      // Never send a free member the visitor's ID, name or original photo.
      const id = createHmac('sha256', process.env.JWT_SECRET!).update(ownerId + ':' + row.visitorId).digest('hex');
      items.push({ id, ...(locked ? {} : { userId: profile.user.id, name: profile.user.name }), photo, viewedAt: new Date(row.viewedAt) });
    }
    return { locked, items, hasMore: rows.length > limit, nextOffset: offset + page.length };
  }

  async profileVisitorDetails(ownerId: string, visitorId: string) {
    const owner = await this.userRepo.findOne({ where: { id: ownerId, status: 'active' }, select: ['id', 'plan', 'planExpiresAt'] });
    if (!owner) throw new NotFoundException('User not found.');
    const recorded = await this.profileViewRepo.createQueryBuilder('view')
      .where('view.profileUserId = :ownerId AND view.viewerUserId = :visitorId AND view.detailViewedAt IS NOT NULL', { ownerId, visitorId }).getExists();
    if (!recorded || !await this.canViewVisitor(ownerId, visitorId)) throw new NotFoundException('Visitor is unavailable.');
    const details = await this.findProfileDetails(visitorId, ownerId);
    await this.recordProfileView(visitorId, ownerId, true);
    return details;
  }

  private compatibilityScore(owner: User, other: User): number {
    const normalize = (values?: string[]) => new Set(
      (values || []).map((value) => value.trim().toLowerCase()).filter(Boolean),
    );
    const overlap = (left?: string[], right?: string[]) => {
      const a = normalize(left);
      const b = normalize(right);
      if (!a.size && !b.size) return null;
      const shared = [...a].filter((value) => b.has(value)).length;
      const total = new Set([...a, ...b]).size;
      return total ? shared / total : 0;
    };

    const tagScores = [
      overlap(owner.interests, other.interests),
      overlap(owner.personalityWords, other.personalityWords),
      overlap(owner.hobbies, other.hobbies),
    ].filter((value): value is number => value !== null);
    const tagAverage = tagScores.length
      ? tagScores.reduce((sum, value) => sum + value, 0) / tagScores.length
      : 0;
    const sameGoal = owner.relationshipGoal && other.relationshipGoal
      && owner.relationshipGoal.toLowerCase() === other.relationshipGoal.toLowerCase() ? 1 : 0;
    const sameCity = owner.city && other.city
      && owner.city.toLowerCase() === other.city.toLowerCase() ? 1 : 0;
    const sameReligion = owner.religion && other.religion
      && owner.religion.toLowerCase() === other.religion.toLowerCase() ? 1 : 0;

    return Math.round((tagAverage * 0.7 + sameGoal * 0.15 + sameCity * 0.1 + sameReligion * 0.05) * 100);
  }

  async getProfileInsights(userId: string): Promise<{
    profileViews7d: number;
    likesReceived: number;
    compatibilityAverage: number | null;
  }> {
    const owner = await this.userRepo.findOne({ where: { id: userId } });
    if (!owner) throw new NotFoundException('User not found.');

    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const viewsResult = await this.profileViewRepo
      .createQueryBuilder('view')
      .select('COUNT(*)', 'count')
      .where('view.profileUserId = :userId', { userId })
      .andWhere('view.createdAt >= :sevenDaysAgo', { sevenDaysAgo })
      .getRawOne();

    const receivedLikes = await this.matchRepo.createQueryBuilder('relation')
      .select(['relation.senderId', 'relation.receiverId'])
      .where("relation.status <> 'BLOCKED'")
      .andWhere('((relation.receiverId = :userId AND relation.senderLiked = 1) OR (relation.senderId = :userId AND relation.receiverLiked = 1))', { userId })
      .getMany();
    const likerIds = [...new Set(receivedLikes.map(like => like.senderId === userId ? like.receiverId : like.senderId))];
    const likers = likerIds.length
      ? await this.userRepo.createQueryBuilder('user')
        .where('user.id IN (:...likerIds)', { likerIds })
        .getMany()
      : [];
    const scores = likers.map((liker) => this.compatibilityScore(owner, liker));

    return {
      profileViews7d: Number(viewsResult?.count || 0),
      likesReceived: likerIds.length,
      compatibilityAverage: scores.length
        ? Math.round(scores.reduce((sum, score) => sum + score, 0) / scores.length)
        : null,
    };
  }

  async rechargeCoins(userId: string, amount: number): Promise<{ coinBalance: number }> {
    throw new BadRequestException('Direct coin credit is disabled. Complete payment through Razorpay checkout.');
  }

  async spendCoins(userId: string, amount: number): Promise<{ coinBalance: number; earnedCoinBalance: number }> {
    const coins = Number(amount);
    if (!Number.isInteger(coins) || coins < 1) {
      throw new BadRequestException('Invalid coin amount.');
    }
    return this.dataSource.transaction(async (manager) => {
      const user = await manager.getRepository(User).findOne({ where: { id: userId }, lock: { mode: 'pessimistic_write' } });
      if (!user || user.coinBalance + user.earnedCoinBalance < coins) throw new BadRequestException('Not enough coins. Please recharge your wallet.');
      this.deductRechargeFirst(user, coins);
      await manager.getRepository(User).save(user);
      await manager.getRepository(CoinTransaction).save(manager.getRepository(CoinTransaction).create({
        type: 'theme', status: 'completed', userId, senderId: userId, receiverId: null,
        grossCoins: coins, userCoins: 0, platformCoins: coins, label: 'Premium theme unlock', payoutAccount: null,
      }));
      return { coinBalance: user.coinBalance, earnedCoinBalance: user.earnedCoinBalance };
    });
  }

  private deductRechargeFirst(user: User, coins: number) {
    const rechargeCoinsUsed = Math.min(user.coinBalance || 0, coins);
    const earnedCoinsUsed = coins - rechargeCoinsUsed;
    user.coinBalance -= rechargeCoinsUsed;
    user.earnedCoinBalance -= earnedCoinsUsed;
  }

  async sendGift(userId: string, receiverId: string, amount: number, label?: string) {
    // A catalog gift always costs its catalog price, whatever amount the client sent.
    const catalogGift = findGift(label);
    const coins = catalogGift ? catalogGift.price : Number(amount);
    if (!receiverId || receiverId === userId) throw new BadRequestException('Choose another user to receive this gift.');
    if (!Number.isInteger(coins) || coins < 1) throw new BadRequestException('Invalid gift amount.');
    const settings = await this.directCalls.settings();
    return this.dataSource.transaction(async (manager) => {
      const users = await manager.getRepository(User).find({
        where: { id: In([userId, receiverId]) },
        lock: { mode: 'pessimistic_write' },
      });
      const sender = users.find((user) => user.id === userId);
      const receiver = users.find((user) => user.id === receiverId);
      if (!sender || !receiver) throw new NotFoundException('Gift sender or receiver was not found.');
      if (sender.coinBalance + sender.earnedCoinBalance < coins) throw new BadRequestException('Not enough coins. Please recharge your wallet.');
      const share = await this.directCalls.revenueShare(manager, receiver, coins, 'chatGift', settings);
      const receiverCoins = share.userCoins;
      this.deductRechargeFirst(sender, coins);
      receiver.earnedCoinBalance += receiverCoins;
      await manager.getRepository(User).save([sender, receiver]);
      await manager.getRepository(CoinTransaction).save(manager.getRepository(CoinTransaction).create({
        type: 'gift', status: 'completed', userId, senderId: userId, receiverId,
        grossCoins: coins, ...share,
        label: String(label || 'Gift').slice(0, 120), payoutAccount: null,
      }));
      return { coinBalance: sender.coinBalance, earnedCoinBalance: sender.earnedCoinBalance, receiverCoins, platformCoins: share.platformCoins };
    });
  }

  async requestWithdrawal(userId: string, amount: number, payoutAccount: string) {
    throw new BadRequestException('Use the secure wallet payout endpoint for withdrawals.');
  }

  async getCoinTransactions() {
    const rows = await this.coinTransactionRepo.find({ order: { createdAt: 'DESC' }, take: 1000 });
    const ids = [...new Set(rows.flatMap((row) => [row.userId, row.senderId, row.receiverId]).filter((id): id is string => Boolean(id)))];
    const users = ids.length ? await this.userRepo.find({ select: ['id', 'name', 'email', 'phone', 'gender', 'birthDate', 'city', 'profession'], where: { id: In(ids) } }) : [];
    const names = new Map(users.map((user) => [user.id, {
      name: user.name,
      email: user.email,
      phone: user.phone,
      gender: user.gender,
      birthDate: user.birthDate,
      city: user.city,
      profession: user.profession,
    }]));
    const coordinatorIds = [...new Set(rows.map((row) => row.coordinatorId).filter((id): id is string => Boolean(id)))];
    const coordinators = coordinatorIds.length ? await this.dataSource.getRepository(Coordinator).find({ select: ['id', 'name', 'email'], where: { id: In(coordinatorIds) } }) : [];
    const coordinatorById = new Map(coordinators.map((coordinator) => [coordinator.id, { name: coordinator.name, email: coordinator.email }]));
    return rows.map((row) => ({
      ...row,
      coordinator: row.coordinatorId ? coordinatorById.get(row.coordinatorId) || null : null,
      user: row.userId ? names.get(row.userId) || null : null,
      sender: row.senderId ? names.get(row.senderId) || null : null,
      receiver: row.receiverId ? names.get(row.receiverId) || null : null,
    }));
  }

  /**
   * Super-admin view of one member's coin history: every row they paid, received
   * or requested (unpaid and cancelled checkouts included), signed from their side.
   */
  async getUserCoinTransactions(userId: string) {
    const member = await this.userRepo.findOne({ where: { id: userId }, select: ['id', 'name', 'email', 'gender', 'isGuest', 'coinBalance', 'earnedCoinBalance'] });
    if (!member) throw new NotFoundException('User not found.');
    const rows = await this.coinTransactionRepo.createQueryBuilder('tx')
      .where('(tx.userId = :userId OR tx.senderId = :userId OR tx.receiverId = :userId)', { userId })
      // A referral writes one row for each side; only this member's own row belongs here.
      .andWhere("(tx.type <> 'referral' OR tx.userId = :userId)", { userId })
      .orderBy('tx.createdAt', 'DESC')
      .take(500)
      .getMany();
    const otherIds = [...new Set(rows.map((row) => (row.senderId === userId ? row.receiverId : row.senderId)).filter((id): id is string => Boolean(id) && id !== userId))];
    const others = otherIds.length ? await this.userRepo.find({ select: ['id', 'name', 'email'], where: { id: In(otherIds) } }) : [];
    const otherById = new Map(others.map((other) => [other.id, { id: other.id, name: other.name, email: other.email }]));
    const summary = { rechargedPaise: 0, rechargedCoins: 0, spentCoins: 0, earnedCoins: 0, withdrawnCoins: 0, giftedByAdminCoins: 0, referralCoins: 0 };
    const bonusWallet: 'coins' | 'earnings' = isEarner(member) ? 'earnings' : 'coins';
    const transactions = rows.map((tx) => {
      const sent = tx.senderId === userId;
      const settled = tx.status === 'completed';
      let coins: number;
      let wallet: 'coins' | 'earnings';
      switch (tx.type) {
        case 'recharge':
          coins = tx.grossCoins; wallet = 'coins';
          if (settled) { summary.rechargedCoins += tx.grossCoins; summary.rechargedPaise += tx.amountPaise || 0; }
          break;
        case 'admin_credit':
          coins = tx.userCoins || tx.grossCoins; wallet = 'coins';
          if (settled) summary.giftedByAdminCoins += coins;
          break;
        case 'referral':
          // Bonus paid by the platform: always a credit.
          coins = tx.userCoins || tx.grossCoins; wallet = bonusWallet;
          if (settled) summary.referralCoins += coins;
          break;
        case 'withdrawal':
          coins = -tx.grossCoins; wallet = 'earnings';
          if (tx.status === 'completed' || tx.status === 'pending') summary.withdrawnCoins += tx.grossCoins;
          break;
        case 'gift':
        case 'call':
          coins = sent ? -tx.grossCoins : tx.userCoins; wallet = sent ? 'coins' : 'earnings';
          if (settled) { if (sent) summary.spentCoins += tx.grossCoins; else summary.earnedCoins += tx.userCoins; }
          break;
        default:
          coins = -tx.grossCoins; wallet = 'coins';
          if (settled) summary.spentCoins += tx.grossCoins;
      }
      const otherId = tx.type === 'referral' ? (tx.senderId === userId ? tx.receiverId : tx.senderId) : sent ? tx.receiverId : tx.senderId;
      return {
        id: tx.id,
        type: tx.type,
        status: tx.status,
        label: tx.label,
        coins,
        wallet,
        amountPaise: tx.amountPaise ?? null,
        couponCode: tx.couponCode ?? null,
        gatewayPaymentId: tx.gatewayPaymentId ?? null,
        counterpart: otherId && otherId !== userId ? otherById.get(otherId) || null : null,
        createdAt: tx.createdAt,
      };
    });
    return {
      user: { id: member.id, name: member.name, email: member.email },
      balances: { coins: member.coinBalance || 0, earnings: member.earnedCoinBalance || 0 },
      summary,
      transactions,
    };
  }

  async creditGiftCoins(userId: string, amount: number, note: string, adminId: string) {
    const targetId = userId.trim();
    const coins = Number(amount);
    if (!targetId) throw new BadRequestException('Select a user to receive coins.');
    if (!Number.isInteger(coins) || coins < 1 || coins > 1000000) {
      throw new BadRequestException('Enter a whole coin amount between 1 and 1,000,000.');
    }

    return this.dataSource.transaction(async (manager) => {
      const userRepository = manager.getRepository(User);
      const user = await userRepository.findOne({
        where: { id: targetId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user || user.role !== 'user') throw new NotFoundException('Member account was not found.');

      user.coinBalance = Number(user.coinBalance || 0) + coins;
      await userRepository.save(user);
      await manager.getRepository(CoinTransaction).save(manager.getRepository(CoinTransaction).create({
        type: 'admin_credit',
        status: 'completed',
        userId: user.id,
        senderId: adminId || null,
        receiverId: user.id,
        grossCoins: coins,
        userCoins: coins,
        platformCoins: 0,
        label: (note.trim() ? `Super Admin credit: ${note.trim()}` : 'Super Admin gift coin credit').slice(0, 120),
        payoutAccount: null,
      }));

      return {
        success: true,
        coinsAdded: coins,
        coinBalance: user.coinBalance,
        user: { id: user.id, name: user.name, email: user.email },
      };
    });
  }

  async updateWithdrawalStatus(id: string, status: 'completed' | 'rejected') {
    if (status !== 'completed' && status !== 'rejected') throw new BadRequestException('Invalid withdrawal status.');
    const updated = await this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(CoinTransaction);
      const transaction = await repository.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!transaction || transaction.type !== 'withdrawal') throw new NotFoundException('Withdrawal request not found.');
      if (transaction.status !== 'pending') throw new BadRequestException('This withdrawal request is already processed.');
      if (status === 'rejected' && transaction.userId) {
        const user = await manager.getRepository(User).findOne({ where: { id: transaction.userId }, lock: { mode: 'pessimistic_write' } });
        if (user) {
          user.earnedCoinBalance += transaction.grossCoins;
          await manager.getRepository(User).save(user);
        }
      } else if (status === 'rejected' && transaction.coordinatorId) {
        const coordinator = await manager.getRepository(Coordinator).findOne({ where: { id: transaction.coordinatorId }, lock: { mode: 'pessimistic_write' } });
        if (coordinator) {
          coordinator.earnedCoinBalance += transaction.grossCoins;
          await manager.getRepository(Coordinator).save(coordinator);
        }
      }
      transaction.status = status;
      return repository.save(transaction);
    });
    // Tell the member or coordinator; does not block or fail the status change.
    void this.payouts.notifyWithdrawalStatus(updated.id);
    return updated;
  }
}

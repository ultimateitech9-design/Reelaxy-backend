import { applyBlock, BlockScope, callsBlocked } from '../matches/block-scope';
import { findGift } from '../common/gift-catalog';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, MoreThanOrEqual, Not, Repository } from 'typeorm';
import { User } from '../users/user.entity';
import { Coordinator } from '../coordinators/coordinator.entity';
import { CoinTransaction } from '../users/coin-transaction.entity';
import { MatchRelation, MatchStatus } from '../matches/match.entity';
import { PlatformSetting } from '../platform/platform-setting.entity';
import { VideoCall, VideoCallType } from '../messages/video-call.entity';
import { dayStart, monthStartIndia } from '../plans/plan-entitlements';
import { Contact } from '../support/contact.entity';
import { EventEmitter } from 'node:events';

/** Super-admin editable rules for paid direct calls (platform_settings 'direct_calls'). */
export type DirectCallSettings = {
  enabled: boolean;
  /** Super-admin switch: when off, nobody gets free trial calls and every call needs coins. */
  freeCallsEnabled: boolean;
  videoRatePerMinute: number;
  audioRatePerMinute: number;
  freeCallsPerMonth: number;
  freeVideoSeconds: number;
  freeAudioSeconds: number;
  /** Share of every charged minute for the receiver; the receiver's coordinator gets coordinatorPercent. */
  receiverPercent: number;
  coordinatorPercent: number;
  receiverWithoutCoordinatorPercent: number;
  /** Direct calls one caller may start to the same person per day (spam guard). */
  maxCallsPerReceiverPerDay: number;
  /** Coin packs offered in the upgrade popup (1 coin = ₹1). */
  packs: number[];
  /** Gifts that can be sent during a call (coins) and the receiver's share of them. */
  giftAmounts: number[];
  giftReceiverPercent: number;
  giftCoordinatorPercent: number;
  giftReceiverWithoutCoordinatorPercent: number;
  /** Compatibility until a super admin first saves the unified gift rules. */
  giftSharingConfigured?: boolean;
};

export const DEFAULT_DIRECT_CALL_SETTINGS: DirectCallSettings = {
  enabled: true,
  freeCallsEnabled: true,
  videoRatePerMinute: 20,
  audioRatePerMinute: 10,
  freeCallsPerMonth: 7,
  freeVideoSeconds: 30,
  freeAudioSeconds: 20,
  receiverPercent: 50,
  coordinatorPercent: 10,
  receiverWithoutCoordinatorPercent: 60,
  maxCallsPerReceiverPerDay: 5,
  packs: [299, 499, 999],
  giftAmounts: [100, 250, 500, 1000],
  giftReceiverPercent: 70,
  giftCoordinatorPercent: 0,
  giftReceiverWithoutCoordinatorPercent: 70,
};

const SETTINGS_KEY = 'direct_calls';

/** Error code the client uses to open the upgrade popup. */
export const UPGRADE_REQUIRED = 'UPGRADE_REQUIRED';

export type DirectCallPlan = { isFreeTrial: boolean; ratePerMinute: number };

export type MinuteCharge =
  | { charged: true; coinsCharged: number; billedMinutes: number; balance: number; minutesLeft: number }
  | { charged: false; balance: number };

function wholeNumber(value: unknown, min: number, max: number, field: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new BadRequestException(`${field} must be a whole number between ${min} and ${max}.`);
  }
  return number;
}

@Injectable()
export class DirectCallsService {
  readonly callPreferenceEvents = new EventEmitter();
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectRepository(PlatformSetting) private readonly settingRepo: Repository<PlatformSetting>,
    @InjectRepository(VideoCall) private readonly callRepo: Repository<VideoCall>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(MatchRelation) private readonly matchRepo: Repository<MatchRelation>,
    @InjectRepository(Contact) private readonly contactRepo: Repository<Contact>,
  ) {}

  // --- Safety ---------------------------------------------------------------

  /**
   * Blocks another user from calls (and chat, for matches). Works without a
   * match: a BLOCKED relation is created whose pre-block status is DECLINED,
   * so unblocking never turns it into a match.
   */
  async blockUser(userId: string, otherUserId: string, scope: BlockScope = 'all') {
    if (!otherUserId || otherUserId === userId) throw new BadRequestException('Choose another user to block.');
    const relation = await this.matchRepo.findOne({
      where: [
        { senderId: userId, receiverId: otherUserId },
        { senderId: otherUserId, receiverId: userId },
      ],
    });
    if (relation) {
      await this.matchRepo.save(applyBlock(relation, userId, scope));
    } else {
      // No relation yet: a full block is a BLOCKED row whose pre-block status is DECLINED,
      // so unblocking never turns it into a match; a partial block keeps it DECLINED.
      await this.matchRepo.save(this.matchRepo.create({
        senderId: userId,
        receiverId: otherUserId,
        status: scope === 'all' ? MatchStatus.BLOCKED : MatchStatus.DECLINED,
        statusBeforeBlock: scope === 'all' ? MatchStatus.DECLINED : null,
        blockedByUserId: userId,
        blockScope: scope,
      }));
    }
    return { blocked: true, scope };
  }

  /** Files a report from the call screen into the super-admin complaints queue. */
  async reportCall(userId: string, callId: string, reason: string, details: string) {
    const call = await this.callRepo.findOne({ where: { id: callId } });
    if (!call || (call.callerId !== userId && call.receiverId !== userId)) throw new NotFoundException('Call not found.');
    const reportedId = call.callerId === userId ? call.receiverId : call.callerId;
    const users = await this.userRepo.find({ where: { id: In([userId, reportedId]) }, select: { id: true, name: true, email: true } });
    const reporter = users.find((user) => user.id === userId);
    const reported = users.find((user) => user.id === reportedId);
    const safeReason = String(reason || 'Other').slice(0, 80);
    await this.contactRepo.save(this.contactRepo.create({
      name: reporter?.name || 'Reelaxy user',
      email: reporter?.email || 'unknown@reelaxy.com',
      subject: `Call report: ${safeReason}`.slice(0, 255),
      message: [
        `Reported user: ${reported?.name || 'Unknown'} (${reportedId}, ${reported?.email || 'no email'})`,
        `Reported by: ${reporter?.name || 'Unknown'} (${userId})`,
        `Call: ${call.id} · ${call.mode} ${call.callType} call · ${call.createdAt.toISOString()}`,
        `Reason: ${safeReason}`,
        details ? `Details: ${String(details).slice(0, 2000)}` : '',
      ].filter(Boolean).join('\n'),
    }));
    return { reported: true };
  }

  /** Report a member from their profile (Discover ⋮ menu); goes to super-admin complaints. */
  async reportUser(userId: string, reportedId: string, reason: string, details: string) {
    if (!reportedId || reportedId === userId) throw new BadRequestException('Choose another member to report.');
    const users = await this.userRepo.find({ where: { id: In([userId, reportedId]) }, select: { id: true, name: true, email: true } });
    const reporter = users.find((user) => user.id === userId);
    const reported = users.find((user) => user.id === reportedId);
    if (!reported) throw new NotFoundException('Member not found.');
    const safeReason = String(reason || 'Other').slice(0, 80);
    await this.contactRepo.save(this.contactRepo.create({
      name: reporter?.name || 'Reelaxy user',
      email: reporter?.email || 'unknown@reelaxy.com',
      subject: `Profile report: ${safeReason}`.slice(0, 255),
      message: [
        `Reported user: ${reported.name || 'Unknown'} (${reportedId}, ${reported.email || 'no email'})`,
        `Reported by: ${reporter?.name || 'Unknown'} (${userId})`,
        'Where: Discover profile',
        `Reason: ${safeReason}`,
        details ? `Details: ${String(details).slice(0, 2000)}` : '',
      ].filter(Boolean).join('\n'),
    }));
    return { reported: true };
  }

  // --- Settings -------------------------------------------------------------

  async settings(): Promise<DirectCallSettings> {
    const row = await this.settingRepo.findOne({ where: { key: SETTINGS_KEY } });
    // Read the old persisted key while exposing only coordinator terminology.
    const { agentPercent, ...stored } = (row?.value || {}) as Partial<DirectCallSettings> & { agentPercent?: number };
    const coordinatorPercent = stored.coordinatorPercent ?? agentPercent ?? DEFAULT_DIRECT_CALL_SETTINGS.coordinatorPercent;
    return { ...DEFAULT_DIRECT_CALL_SETTINGS, ...stored, coordinatorPercent,
      giftSharingConfigured: stored.giftReceiverWithoutCoordinatorPercent !== undefined,
      receiverWithoutCoordinatorPercent: stored.receiverWithoutCoordinatorPercent ?? ((stored.receiverPercent ?? DEFAULT_DIRECT_CALL_SETTINGS.receiverPercent) + coordinatorPercent),
      giftReceiverWithoutCoordinatorPercent: stored.giftReceiverWithoutCoordinatorPercent ?? stored.giftReceiverPercent ?? DEFAULT_DIRECT_CALL_SETTINGS.giftReceiverPercent };
  }

  async updateSettings(input: Partial<DirectCallSettings>): Promise<DirectCallSettings> {
    const current = await this.settings();
    const next: DirectCallSettings = {
      enabled: input.enabled === undefined ? current.enabled : Boolean(input.enabled),
      freeCallsEnabled: input.freeCallsEnabled === undefined ? current.freeCallsEnabled : Boolean(input.freeCallsEnabled),
      videoRatePerMinute: wholeNumber(input.videoRatePerMinute ?? current.videoRatePerMinute, 1, 10000, 'Video rate'),
      audioRatePerMinute: wholeNumber(input.audioRatePerMinute ?? current.audioRatePerMinute, 1, 10000, 'Audio rate'),
      freeCallsPerMonth: wholeNumber(input.freeCallsPerMonth ?? current.freeCallsPerMonth, 0, 1000, 'Free calls per month'),
      freeVideoSeconds: wholeNumber(input.freeVideoSeconds ?? current.freeVideoSeconds, 5, 3600, 'Free video seconds'),
      freeAudioSeconds: wholeNumber(input.freeAudioSeconds ?? current.freeAudioSeconds, 5, 3600, 'Free audio seconds'),
      receiverPercent: wholeNumber(input.receiverPercent ?? current.receiverPercent, 0, 100, 'Receiver share'),
      coordinatorPercent: wholeNumber(input.coordinatorPercent ?? current.coordinatorPercent, 0, 100, 'Coordinator share'),
      receiverWithoutCoordinatorPercent: wholeNumber(input.receiverWithoutCoordinatorPercent ?? current.receiverWithoutCoordinatorPercent, 0, 100, 'Call receiver share without agent'),
      maxCallsPerReceiverPerDay: wholeNumber(input.maxCallsPerReceiverPerDay ?? current.maxCallsPerReceiverPerDay, 1, 1000, 'Calls per person per day'),
      packs: Array.isArray(input.packs)
        ? input.packs.map((coins) => wholeNumber(coins, 10, 100000, 'Pack coins'))
        : current.packs,
      giftAmounts: Array.isArray(input.giftAmounts)
        ? input.giftAmounts.map((coins) => wholeNumber(coins, 1, 100000, 'Gift amount'))
        : current.giftAmounts,
      giftReceiverPercent: wholeNumber(input.giftReceiverPercent ?? current.giftReceiverPercent, 0, 100, 'Gift receiver share'),
      giftCoordinatorPercent: wholeNumber(input.giftCoordinatorPercent ?? current.giftCoordinatorPercent, 0, 100, 'Gift agent share'),
      giftReceiverWithoutCoordinatorPercent: wholeNumber(input.giftReceiverWithoutCoordinatorPercent ?? current.giftReceiverWithoutCoordinatorPercent, 0, 100, 'Gift receiver share without agent'),
    };
    if (!next.giftAmounts.length || next.giftAmounts.length > 6) throw new BadRequestException('Offer between 1 and 6 gift amounts.');
    if (next.receiverPercent + next.coordinatorPercent > 100) {
      throw new BadRequestException('Receiver and coordinator shares cannot exceed 100%.');
    }
    if (next.giftReceiverPercent + next.giftCoordinatorPercent > 100) {
      throw new BadRequestException('Gift receiver and agent shares cannot exceed 100%.');
    }
    if (!next.packs.length || next.packs.length > 6) throw new BadRequestException('Offer between 1 and 6 coin packs.');
    await this.settingRepo.save(this.settingRepo.create({ key: SETTINGS_KEY, value: next }));
    return next;
  }

  rateFor(settings: DirectCallSettings, callType: VideoCallType) {
    return callType === 'video' ? settings.videoRatePerMinute : settings.audioRatePerMinute;
  }

  /** Called within the payment transaction; credits the receiver's active agent. */
  async revenueShare(manager: EntityManager, receiver: User, gross: number, kind: 'call' | 'gift' | 'chatGift', settings: DirectCallSettings) {
    const coordinator = receiver.createdByCoordinatorId
      ? await manager.getRepository(Coordinator).findOne({ where: { id: receiver.createdByCoordinatorId, status: 'active' }, lock: { mode: 'pessimistic_write' } })
      : null;
    const legacyChatGift = kind === 'chatGift' && !settings.giftSharingConfigured;
    const userPercent = legacyChatGift ? 80 : kind === 'call'
      ? (coordinator ? settings.receiverPercent : settings.receiverWithoutCoordinatorPercent)
      : (coordinator ? settings.giftReceiverPercent : settings.giftReceiverWithoutCoordinatorPercent);
    const agentPercent = kind === 'call' ? settings.coordinatorPercent : settings.giftCoordinatorPercent;
    const userCoins = Math.floor(gross * userPercent / 100);
    const coordinatorCoins = coordinator && !legacyChatGift ? Math.floor(gross * agentPercent / 100) : 0;
    if (coordinator && coordinatorCoins) {
      coordinator.earnedCoinBalance += coordinatorCoins;
      await manager.getRepository(Coordinator).save(coordinator);
    }
    return { userCoins, coordinatorId: coordinator?.id ?? null, coordinatorCoins, platformCoins: gross - userCoins - coordinatorCoins };
  }

  /**
   * What this member earns as a receiver, using the same rules as revenueShare:
   * a woman with an active coordinator gets the "with agent" share.
   */
  async earningTerms(userId: string) {
    const [settings, user] = await Promise.all([
      this.settings(),
      this.userRepo.findOne({ where: { id: userId }, select: { id: true, createdByCoordinatorId: true } }),
    ]);
    if (!user) throw new NotFoundException('User not found.');
    const coordinator = user.createdByCoordinatorId
      ? await this.dataSource.getRepository(Coordinator).exists({ where: { id: user.createdByCoordinatorId, status: 'active' } })
      : false;
    const callPercent = coordinator ? settings.receiverPercent : settings.receiverWithoutCoordinatorPercent;
    const giftPercent = coordinator ? settings.giftReceiverPercent : settings.giftReceiverWithoutCoordinatorPercent;
    return {
      callPercent,
      giftPercent,
      videoRatePerMinute: settings.videoRatePerMinute,
      audioRatePerMinute: settings.audioRatePerMinute,
      videoEarningPerMinute: Math.floor(settings.videoRatePerMinute * callPercent / 100),
      audioEarningPerMinute: Math.floor(settings.audioRatePerMinute * callPercent / 100),
      giftAmounts: settings.giftAmounts,
    };
  }

  freeSecondsFor(settings: DirectCallSettings, callType: VideoCallType) {
    return callType === 'video' ? settings.freeVideoSeconds : settings.freeAudioSeconds;
  }

  // --- Per-user state -------------------------------------------------------

  /** Free direct calls this month: only answered calls count. */
  async freeCallsUsed(userId: string): Promise<number> {
    return this.callRepo.count({
      where: { callerId: userId, mode: 'direct', isFreeTrial: true, startedAt: Not(IsNull()), createdAt: MoreThanOrEqual(monthStartIndia()) },
    });
  }

  async summary(userId: string) {
    const [settings, user, used] = await Promise.all([
      this.settings(),
      this.userRepo.findOne({ where: { id: userId }, select: { id: true, coinBalance: true, earnedCoinBalance: true, allowDirectCalls: true } }),
      this.freeCallsUsed(userId),
    ]);
    if (!user) throw new NotFoundException('User not found.');
    return {
      enabled: settings.enabled,
      videoRatePerMinute: settings.videoRatePerMinute,
      audioRatePerMinute: settings.audioRatePerMinute,
      freeCallsEnabled: settings.freeCallsEnabled,
      freeCallsPerMonth: settings.freeCallsEnabled ? settings.freeCallsPerMonth : 0,
      freeCallsRemaining: settings.freeCallsEnabled ? Math.max(0, settings.freeCallsPerMonth - used) : 0,
      freeVideoSeconds: settings.freeVideoSeconds,
      freeAudioSeconds: settings.freeAudioSeconds,
      packs: settings.packs,
      giftAmounts: settings.giftAmounts,
      balance: user.coinBalance + user.earnedCoinBalance,
      allowDirectCalls: user.allowDirectCalls,
    };
  }

  async setAllowDirectCalls(userId: string, allow: boolean) {
    if (typeof allow !== 'boolean') throw new BadRequestException('allowDirectCalls must be true or false.');
    const updated = await this.userRepo.update(userId, { allowDirectCalls: allow });
    if (!updated.affected) throw new NotFoundException('User not found.');
    await Promise.all(this.callPreferenceEvents.listeners('changed').map(listener => listener(userId, allow)));
    return { allowDirectCalls: allow };
  }

  /** Serialize delivery against toggling the receiver's preference off. */
  async whileIncomingCallsAllowed<T>(userId: string, deliver: () => Promise<T>): Promise<T> {
    return this.dataSource.transaction(async manager => {
      const user = await manager.getRepository(User).findOne({ where: { id: userId, status: 'active', role: 'user' }, select: ['id', 'allowDirectCalls'], lock: { mode: 'pessimistic_write' } });
      if (!user?.allowDirectCalls) throw new ForbiddenException('This user has turned off incoming calls.');
      return deliver();
    });
  }

  // --- Starting a call ------------------------------------------------------

  /**
   * Validates a direct call and decides how it is paid for: from coins when the
   * caller can afford at least one minute, otherwise from the monthly free
   * allowance. Throws UPGRADE_REQUIRED when neither is available.
   */
  async planCall(callerId: string, receiverId: string, callType: VideoCallType): Promise<DirectCallPlan> {
    const settings = await this.settings();
    if (!settings.enabled) throw new ForbiddenException('Direct calls are currently unavailable.');
    if (!receiverId || receiverId === callerId) throw new BadRequestException('Choose another user to call.');

    const users = await this.userRepo.find({
      where: { id: In([callerId, receiverId]) },
      select: { id: true, status: true, role: true, coinBalance: true, earnedCoinBalance: true, allowDirectCalls: true },
    });
    const caller = users.find((user) => user.id === callerId);
    const receiver = users.find((user) => user.id === receiverId);
    if (!caller) throw new NotFoundException('User not found.');
    if (!receiver || receiver.status !== 'active' || receiver.role !== 'user') throw new NotFoundException('This user is not available for calls.');

    const relation = await this.matchRepo.findOne({
      where: [
        { senderId: callerId, receiverId },
        { senderId: receiverId, receiverId: callerId },
      ],
    });
    if (callsBlocked(relation)) throw new ForbiddenException('You cannot call this user.');
    if (!receiver.allowDirectCalls) {
      throw new ForbiddenException('This user has turned off incoming calls.');
    }

    const callsToday = await this.callRepo.count({
      where: { callerId, receiverId, mode: 'direct', createdAt: MoreThanOrEqual(dayStart()) },
    });
    if (callsToday >= settings.maxCallsPerReceiverPerDay) {
      throw new ForbiddenException('You have reached today\'s call limit for this user. Try again tomorrow.');
    }

    const ratePerMinute = this.rateFor(settings, callType);
    if (caller.coinBalance + caller.earnedCoinBalance >= ratePerMinute) return { isFreeTrial: false, ratePerMinute };
    if (settings.freeCallsEnabled && (await this.freeCallsUsed(callerId)) < settings.freeCallsPerMonth) return { isFreeTrial: true, ratePerMinute };
    throw new ForbiddenException(UPGRADE_REQUIRED);
  }

  async createCall(callerId: string, receiverId: string, callType: VideoCallType, plan: DirectCallPlan): Promise<VideoCall> {
    return this.callRepo.save(this.callRepo.create({
      conversationId: null,
      callerId,
      receiverId,
      callType,
      mode: 'direct',
      isFreeTrial: plan.isFreeTrial,
      ratePerMinute: plan.ratePerMinute,
      status: 'ringing',
    }));
  }

  // --- Billing --------------------------------------------------------------

  /**
   * Charges the next started minute of an active paid direct call and splits
   * it between receiver, the receiver's coordinator and the platform. Returns
   * charged:false (and charges nothing) when the caller cannot afford it.
   */
  async chargeMinute(callId: string): Promise<MinuteCharge> {
    const settings = await this.settings();
    return this.dataSource.transaction(async (manager) => {
      const call = await manager.getRepository(VideoCall).findOne({ where: { id: callId }, lock: { mode: 'pessimistic_write' } });
      if (!call || call.mode !== 'direct' || call.isFreeTrial || call.status !== 'active') return { charged: false, balance: 0 };
      const rate = call.ratePerMinute ?? this.rateFor(settings, call.callType);

      const users = await manager.getRepository(User).find({
        where: { id: In([call.callerId, call.receiverId]) },
        lock: { mode: 'pessimistic_write' },
      });
      const caller = users.find((user) => user.id === call.callerId);
      const receiver = users.find((user) => user.id === call.receiverId);
      if (!caller || !receiver) return { charged: false, balance: 0 };
      const balance = caller.coinBalance + caller.earnedCoinBalance;
      if (balance < rate) return { charged: false, balance };

      const share = await this.revenueShare(manager, receiver, rate, 'call', settings);
      const receiverCoins = share.userCoins;

      // Spend purchased coins first, then earned coins.
      const fromPurchased = Math.min(caller.coinBalance, rate);
      caller.coinBalance -= fromPurchased;
      caller.earnedCoinBalance -= rate - fromPurchased;
      receiver.earnedCoinBalance += receiverCoins;
      await manager.getRepository(User).save([caller, receiver]);

      call.billedMinutes += 1;
      call.coinsCharged += rate;
      await manager.getRepository(VideoCall).save(call);
      await manager.getRepository(CoinTransaction).save(manager.getRepository(CoinTransaction).create({
        type: 'call',
        status: 'completed',
        userId: caller.id,
        senderId: caller.id,
        receiverId: receiver.id,
        callId: call.id,
        grossCoins: rate,
        ...share,
        label: `${call.callType === 'video' ? 'Video' : 'Audio'} call minute ${call.billedMinutes}`,
        payoutAccount: null,
      }));

      const remaining = caller.coinBalance + caller.earnedCoinBalance;
      return { charged: true, coinsCharged: call.coinsCharged, billedMinutes: call.billedMinutes, balance: remaining, minutesLeft: Math.floor(remaining / rate) };
    });
  }

  /** Coins earned from direct calls this month and in total, for the super-admin page. */
  async adminStats() {
    const sums = (since: Date | null) => {
      const query = this.dataSource.getRepository(CoinTransaction).createQueryBuilder('tx')
        .select('COUNT(*)', 'minutes')
        .addSelect('COUNT(DISTINCT tx.callId)', 'paidCalls')
        .addSelect('COALESCE(SUM(tx.grossCoins), 0)', 'coins')
        .addSelect('COALESCE(SUM(tx.userCoins), 0)', 'receiverCoins')
        .addSelect('COALESCE(SUM(tx.coordinatorCoins), 0)', 'coordinatorCoins')
        .addSelect('COALESCE(SUM(tx.platformCoins), 0)', 'platformCoins')
        .where("tx.type = 'call'");
      if (since) query.andWhere('tx.createdAt >= :since', { since });
      return query.getRawOne().then((row) => Object.fromEntries(Object.entries(row ?? {}).map(([key, value]) => [key, Number(value) || 0])));
    };
    const since = monthStartIndia();
    const [month, allTime, callsThisMonth, freeCallsThisMonth] = await Promise.all([
      sums(since),
      sums(null),
      this.callRepo.count({ where: { mode: 'direct', startedAt: Not(IsNull()), createdAt: MoreThanOrEqual(since) } }),
      this.callRepo.count({ where: { mode: 'direct', isFreeTrial: true, startedAt: Not(IsNull()), createdAt: MoreThanOrEqual(since) } }),
    ]);
    return { month: { ...month, answeredCalls: callsThisMonth, freeCalls: freeCallsThisMonth }, allTime };
  }

  /**
   * A gift sent during a call (match or direct). The receiver gets
   * the configured gift share as earnings; agent and platform shares are recorded.
   */
  async sendCallGift(senderId: string, callId: string, amount: number, giftLabel?: string) {
    const settings = await this.settings();
    // Named gifts (rose, kiss, teddy…) are priced from the server catalog; plain coin
    // gifts must be one of the amounts the super admin configured.
    const gift = giftLabel ? findGift(giftLabel) : undefined;
    if (giftLabel && !gift) throw new BadRequestException('This gift is not available.');
    const coins = gift ? gift.price : Number(amount);
    if (!gift && !settings.giftAmounts.includes(coins)) throw new BadRequestException('Choose one of the gift amounts.');
    return this.dataSource.transaction(async (manager) => {
      const call = await manager.getRepository(VideoCall).findOne({ where: { id: callId } });
      if (!call || call.status !== 'active' || (call.callerId !== senderId && call.receiverId !== senderId)) {
        throw new BadRequestException('Gifts can be sent only during an active call.');
      }
      const receiverId = call.callerId === senderId ? call.receiverId : call.callerId;
      const users = await manager.getRepository(User).find({ where: { id: In([senderId, receiverId]) }, lock: { mode: 'pessimistic_write' } });
      const sender = users.find((user) => user.id === senderId);
      const receiver = users.find((user) => user.id === receiverId);
      if (!sender || !receiver) throw new NotFoundException('User not found.');
      if (sender.coinBalance + sender.earnedCoinBalance < coins) throw new ForbiddenException(UPGRADE_REQUIRED);

      const share = await this.revenueShare(manager, receiver, coins, 'gift', settings);
      const receiverCoins = share.userCoins;
      const fromPurchased = Math.min(sender.coinBalance, coins);
      sender.coinBalance -= fromPurchased;
      sender.earnedCoinBalance -= coins - fromPurchased;
      receiver.earnedCoinBalance += receiverCoins;
      await manager.getRepository(User).save([sender, receiver]);
      await manager.getRepository(CoinTransaction).save(manager.getRepository(CoinTransaction).create({
        type: 'gift',
        status: 'completed',
        userId: senderId,
        senderId,
        receiverId,
        callId: call.id,
        grossCoins: coins,
        ...share,
        label: gift ? `Call gift: ${gift.label}` : `Call gift ${coins}`,
        payoutAccount: null,
      }));
      return { receiverId, senderName: sender.name, coins, giftLabel: gift?.label ?? null, giftEmoji: gift?.emoji ?? null, balance: sender.coinBalance + sender.earnedCoinBalance };
    });
  }

  async setEndReason(callId: string, reason: string) {
    await this.callRepo.update(callId, { endReason: reason.slice(0, 30) });
  }
}

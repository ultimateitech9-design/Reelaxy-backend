import { distanceBetweenKm } from '../location/distance';
import { activeBlockScope, applyBlock, BlockScope, removeBlock } from './block-scope';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { MatchRelation, MatchStatus } from './match.entity';
import { Message } from '../messages/message.entity';
import { visibleChatMessageSql } from '../messages/message-visibility';
import { User } from '../users/user.entity';
import { PlanUsageService } from '../plans/plan-usage.service';
import { activePlan, isWoman } from '../plans/plan-entitlements';
import { dayStart } from '../plans/plan-entitlements';

@Injectable()
export class MatchesService {
  constructor(
    @InjectRepository(MatchRelation)
    private matchesRepository: Repository<MatchRelation>,
    @InjectRepository(Message)
    private msgRepo: Repository<Message>,
    @InjectRepository(User)
    private userRepo: Repository<User>,
    private readonly planUsage: PlanUsageService,
  ) {}

  private async assertMatchCapacity(userId: string) {
    const { limits } = await this.planUsage.get(userId);
    const count = await this.matchesRepository.createQueryBuilder('match')
      .where('(match.senderId = :userId OR match.receiverId = :userId)', { userId })
      .andWhere('match.status = :status', { status: MatchStatus.MATCHED })
      .getCount();
    if (count >= limits.matches) {
      throw new BadRequestException(`Your plan allows ${limits.matches} matches. Upgrade your plan to match with more people.`);
    }
  }

  private serializeUser(user?: User, viewer?: Pick<User, 'locationLatitude' | 'locationLongitude'> | null): any {
    if (!user) return null;
    return {
      id: user.id,
      // Distance only (never coordinates), and only when the member shares it.
      distanceKm: viewer && user.showDistance !== false
        ? distanceBetweenKm(viewer.locationLatitude, viewer.locationLongitude, user.locationLatitude, user.locationLongitude)
        : null,
      name: user.name,
      age: user.age,
      // `photos[0]` is the card image. Do not duplicate the same large base64
      // value in `avatarUrl`, which previously doubled the response payload.
      avatarUrl: null,
      // Match cards only display the primary photo. Returning every full-size
      // base64 photo made the response tens of MB for users with many matches.
      photos: user.photos?.length ? [user.photos[0]] : [],
      bio: user.bio,
      isOnline: user.showOnlineStatus !== false && user.status === 'active' && user.isOnline,
      showOnlineStatus: user.showOnlineStatus,
      status: user.status,
    };
  }

  private matchesWithProfilesQuery() {
    // Match cards use a stable subset so unrelated, newly-added user columns
    // cannot break this endpoint before a production schema migration runs.
    return this.matchesRepository
      .createQueryBuilder('match')
      .leftJoin('match.sender', 'sender')
      .leftJoin('match.receiver', 'receiver')
      .addSelect([
        'sender.id', 'sender.name', 'sender.birthDate', 'sender.bio', 'sender.photos', 'sender.isOnline', 'sender.showOnlineStatus', 'sender.status',
        'sender.locationLatitude', 'sender.locationLongitude', 'sender.showDistance',
        'receiver.id', 'receiver.name', 'receiver.birthDate', 'receiver.bio', 'receiver.photos', 'receiver.isOnline', 'receiver.showOnlineStatus', 'receiver.status',
        'receiver.locationLatitude', 'receiver.locationLongitude', 'receiver.showDistance',
      ]);
  }

  private async enrichMatches(matches: MatchRelation[], userId: string): Promise<any[]> {
    if (matches.length === 0) return [];

    // Fetch message metadata for every conversation in one query. The old code
    // executed two queries per match, which made this endpoint increasingly slow.
    const messageSummary = await this.msgRepo
      .createQueryBuilder('message')
      .select('message.conversationId', 'conversationId')
      .addSelect('MAX(message.createdAt)', 'lastMessageTime')
      .addSelect(
        'SUM(CASE WHEN message.receiverId = :userId AND message.isRead = :isRead THEN 1 ELSE 0 END)',
        'unreadCount',
      )
      .addSelect((subQuery) => subQuery
        .select('latest.content')
        .from(Message, 'latest')
        .where('latest.conversationId = message.conversationId')
        .andWhere(visibleChatMessageSql('latest'))
        .orderBy('latest.createdAt', 'DESC')
        .addOrderBy('latest.id', 'DESC')
        .limit(1), 'lastMessage')
      .where('message.conversationId IN (:...matchIds)', { matchIds: matches.map((match) => match.id) })
      .andWhere(visibleChatMessageSql('message'))
      .setParameters({ userId, isRead: false })
      .groupBy('message.conversationId')
      .getRawMany<{ conversationId: string; lastMessageTime: string | Date | null; unreadCount: string; lastMessage: string | null }>();

    const summaries = new Map(messageSummary.map((row) => [row.conversationId, row]));
    const viewer = await this.userRepo.findOne({ where: { id: userId }, select: ['id', 'locationLatitude', 'locationLongitude'] });
    const enriched = matches.map((match) => {
      const summary = summaries.get(match.id);
      return {
        ...match,
        isLiked: match.senderId === userId ? match.senderLiked : match.receiverLiked,
        sender: this.serializeUser(match.sender, viewer),
        receiver: this.serializeUser(match.receiver, viewer),
        lastMessage: summary?.lastMessage ?? null,
        hasMessages: Boolean(summary),
        lastMessageTime: summary?.lastMessageTime || match.createdAt,
        unreadCount: Number(summary?.unreadCount || 0),
      };
    });
    const { limits } = await this.planUsage.get(userId);

    // The first matches a member unlocked remain open. Newer matches above the
    // plan allowance are retained but locked, rather than displacing an older
    // conversation or rejecting the match entirely.
    // Use the complete active-match set so Matches and Messages unlock the
    // exact same conversations even when the dashboard response is paginated.
    const unlockedRows = limits.matches === Number.MAX_SAFE_INTEGER
      ? enriched.filter((match) => match.status === MatchStatus.MATCHED).map((match) => ({ id: match.id }))
      : await this.matchesRepository.createQueryBuilder('candidate')
        .select(['candidate.id'])
        .where('(candidate.senderId = :userId OR candidate.receiverId = :userId)', { userId })
        .andWhere('candidate.status = :status', { status: MatchStatus.MATCHED })
        .andWhere(`COALESCE(candidate.hiddenFromChatForUserIds, '') NOT LIKE CONCAT('%', CHAR(34), :userId, CHAR(34), '%')`)
        .orderBy('candidate.updatedAt', 'ASC')
        .addOrderBy('candidate.id', 'ASC')
        .take(limits.matches)
        .getMany();
    const allowedMatchedIds = new Set(unlockedRows.map((match) => match.id));
    const sorted = enriched.sort(
      (a, b) => new Date(b.lastMessageTime).getTime() - new Date(a.lastMessageTime).getTime(),
    );
    return sorted.map((match) => {
      const locked = match.status === MatchStatus.MATCHED && !allowedMatchedIds.has(match.id);
      if (!locked) return { ...match, locked: false };
      const hidden = { id: null, name: 'Someone', photos: [], avatarUrl: null };
      return { ...match, sender: match.senderId === userId ? match.sender : hidden, receiver: match.receiverId === userId ? match.receiver : hidden, locked: true, lastMessage: 'Someone matched with you. Upgrade to unlock.' };
    });
  }

  private async findExisting(senderId: string, receiverId: string): Promise<MatchRelation | null> {
    return this.matchesRepository.findOne({
      where: [
        { senderId, receiverId },
        { senderId: receiverId, receiverId: senderId },
      ],
      relations: ['sender', 'receiver'],
    });
  }

  async presenceRecipients(userId: string) {
    return this.matchesRepository.createQueryBuilder('relation')
      .select(['relation.id', 'relation.senderId', 'relation.receiverId'])
      .where('(relation.senderId = :userId OR relation.receiverId = :userId)', { userId })
      .andWhere('relation.status = :status', { status: MatchStatus.MATCHED })
      .getMany();
  }

  async findAllByStatus(userId: string, status: MatchStatus): Promise<any[]> {
    const matches = await this.matchesWithProfilesQuery()
      .where('(match.senderId = :userId OR match.receiverId = :userId)', { userId })
      .andWhere('match.status = :status', { status })
      .orderBy('match.createdAt', 'DESC')
      .getMany();

    return this.enrichMatches(matches, userId);
  }

  async findAll(userId: string): Promise<any[]> {
    const matches = await this.matchesWithProfilesQuery()
      .where('(match.senderId = :userId OR match.receiverId = :userId)', { userId })
      .orderBy('match.createdAt', 'DESC')
      .getMany();

    return this.enrichMatches(matches, userId);
  }

  /** Resolve an explicitly opened chat even before its first message exists. */
  async findConversation(userId: string, id: string) {
    const match = await this.matchesWithProfilesQuery()
      .where('match.id = :id', { id })
      .andWhere('(match.senderId = :userId OR match.receiverId = :userId)', { userId })
      .andWhere("COALESCE(match.hiddenFromChatForUserIds, '') NOT LIKE CONCAT('%', CHAR(34), :userId, CHAR(34), '%')")
      .getOne();
    if (!match) throw new NotFoundException('Conversation not found. Open the profile from Discover to start chatting.');
    return (await this.enrichMatches([match], userId))[0];
  }

  async findForFilter(
    userId: string,
    filter?: 'active' | 'sent' | 'received' | 'liked_me' | 'i_liked' | 'blocked' | 'messages',
    limit = 12,
    offset = 0,
  ): Promise<any[]> {
    const query = this.matchesWithProfilesQuery()
      .where('(match.senderId = :userId OR match.receiverId = :userId)', { userId });

    if (filter === 'messages') {
      query
        .andWhere(`EXISTS (SELECT 1 FROM messages history WHERE history.conversationId = match.id AND ${visibleChatMessageSql('history')})`)
        .andWhere("COALESCE(match.hiddenFromChatForUserIds, '') NOT LIKE CONCAT('%', CHAR(34), :userId, CHAR(34), '%')");
    } else if (filter === 'active') {
      query
        .andWhere('match.status = :status', { status: MatchStatus.MATCHED })
        .andWhere("COALESCE(match.hiddenFromChatForUserIds, '') NOT LIKE CONCAT('%', CHAR(34), :userId, CHAR(34), '%')");
    } else if (filter === 'sent') {
      query.andWhere('match.status = :status AND match.senderId = :userId', { status: MatchStatus.PENDING, userId });
    } else if (filter === 'received') {
      query.andWhere('match.status = :status AND match.receiverId = :userId', { status: MatchStatus.PENDING, userId });
    } else if (filter === 'liked_me') {
      query.andWhere(
        "match.status <> 'BLOCKED' AND ((match.receiverId = :userId AND match.senderLiked = 1) OR (match.senderId = :userId AND match.receiverLiked = 1))",
        { userId },
      );
    } else if (filter === 'i_liked') {
      query.andWhere(
        "match.status <> 'BLOCKED' AND ((match.senderId = :userId AND match.senderLiked = 1) OR (match.receiverId = :userId AND match.receiverLiked = 1))",
        { userId },
      );
    } else if (filter === 'blocked') {
      query.andWhere(
        "(match.status = :status OR match.blockScope IN ('calls', 'messages')) AND (match.blockedByUserId = :userId OR (match.blockedByUserId IS NULL AND match.senderId = :userId))",
        { status: MatchStatus.BLOCKED, userId },
      );
    } else {
      query.andWhere('match.status IN (:...statuses)', {
        statuses: [MatchStatus.MATCHED, MatchStatus.PENDING, MatchStatus.BLOCKED],
      });
    }

    // Each dashboard tab renders a small page only. Loading every related
    // profile (and its photo) made accounts with many requests unnecessarily
    // slow to open.
    const matches = await query
      .orderBy('match.createdAt', 'DESC')
      .take(Math.min(Math.max(limit, 1), 100))
      .skip(Math.max(offset, 0))
      .getMany();
    const enriched = await this.enrichMatches(matches, userId);
    // Reelaxy has no paid plans: who liked you is always visible.
    return enriched;
  }

  async getSummary(userId: string) {
    const count = (status: MatchStatus, field?: 'senderId' | 'receiverId') => {
      const where: any = { status };
      if (field) where[field] = userId;
      if (field) return this.matchesRepository.count({ where });
      const query = this.matchesRepository.createQueryBuilder('match')
        .where('(match.senderId = :userId OR match.receiverId = :userId)', { userId })
        .andWhere('match.status = :status', { status });
      if (status === MatchStatus.MATCHED) {
        query.andWhere(`COALESCE(match.hiddenFromChatForUserIds, '') NOT LIKE CONCAT('%', CHAR(34), :userId, CHAR(34), '%')`);
      }
      return query.getCount();
    };

    const [active, sent, received, blocked] = await Promise.all([
      count(MatchStatus.MATCHED),
      count(MatchStatus.PENDING, 'senderId'),
      count(MatchStatus.PENDING, 'receiverId'),
      this.matchesRepository.createQueryBuilder('match')
        .where("(match.status = :status OR match.blockScope IN ('calls', 'messages'))", { status: MatchStatus.BLOCKED })
        .andWhere('(match.blockedByUserId = :userId OR (match.blockedByUserId IS NULL AND match.senderId = :userId))', { userId })
        .getCount(),
    ]);
    return { active, sent, received, blocked };
  }

  async create(senderId: string, receiverId: string): Promise<MatchRelation> {
    const match = this.matchesRepository.create({ senderId, receiverId, status: MatchStatus.PENDING, senderLiked: true, receiverLiked: false });
    return this.matchesRepository.save(match);
  }

  async swipe(senderId: string, receiverId: string, action: 'like' | 'unlike' | 'pass') {
    if (!['like', 'unlike', 'pass'].includes(action)) throw new BadRequestException('Unsupported action.');
    if (!receiverId) throw new BadRequestException('receiverId is required.');
    if (senderId === receiverId) throw new BadRequestException('You cannot swipe on your own profile.');
    return this.matchesRepository.manager.transaction(async manager => {
      // Lock the pair in a stable order, including when no relation exists yet.
      const users = await manager.getRepository(User).createQueryBuilder('user')
        .select(['user.id'])
        .where('user.id IN (:...ids)', { ids: [senderId, receiverId] }).orderBy('user.id', 'ASC')
        .setLock('pessimistic_write').getMany();
      if (users.length !== 2) throw new NotFoundException('Profile not found.');
      const repository = manager.getRepository(MatchRelation);
      const existing = await repository.findOne({ where: [{ senderId, receiverId }, { senderId: receiverId, receiverId: senderId }], lock: { mode: 'pessimistic_write' } });
      if (existing?.status === MatchStatus.BLOCKED) throw new BadRequestException('This profile is blocked.');
      if (!existing && action === 'unlike') return { isLiked: false };
      const match = existing || repository.create({ senderId, receiverId, senderLiked: false, receiverLiked: false });
      const liked = action === 'like';
      if (match.senderId === senderId) match.senderLiked = liked;
      else match.receiverLiked = liked;
      // Once a chat is open, unliking must not remove its messages or access.
      if (match.status !== MatchStatus.MATCHED) {
        if (match.senderLiked && match.receiverLiked) match.status = MatchStatus.MATCHED;
        else if (match.senderLiked || match.receiverLiked) {
          if (!match.senderLiked) {
            [match.senderId, match.receiverId] = [match.receiverId, match.senderId];
            [match.senderLiked, match.receiverLiked] = [match.receiverLiked, match.senderLiked];
          }
          match.status = MatchStatus.PENDING;
        } else match.status = MatchStatus.DECLINED;
      }
      const saved = await repository.save(match);
      return { ...saved, isLiked: saved.senderId === senderId ? saved.senderLiked : saved.receiverLiked };
    });
  }

  async updateStatus(id: string, status: MatchStatus): Promise<MatchRelation | null> {
    const match = await this.matchesRepository.findOne({ where: { id } });
    if (match) {
      match.status = status;
      return this.matchesRepository.save(match);
    }
    return null;
  }

  async blockMatch(id: string, blockerUserId: string, scope: BlockScope = 'all'): Promise<MatchRelation> {
    const match = await this.matchesRepository.findOne({ where: { id } });
    if (!match) throw new NotFoundException('Match not found.');
    if (match.senderId !== blockerUserId && match.receiverId !== blockerUserId) {
      throw new ForbiddenException('You are not part of this match.');
    }
    return this.matchesRepository.save(applyBlock(match, blockerUserId, scope));
  }

  async unblockMatch(id: string, userId: string): Promise<MatchRelation> {
    const match = await this.matchesRepository.findOne({ where: { id } });
    if (!match) throw new NotFoundException('Match not found.');
    if (match.senderId !== userId && match.receiverId !== userId) {
      throw new ForbiddenException('You are not part of this match.');
    }
    if (!activeBlockScope(match)) return match;
    return this.matchesRepository.save(removeBlock(match, userId));
  }
  async respond(id: string, action: 'accept' | 'decline', userId?: string): Promise<MatchRelation> {
    const match = await this.matchesRepository.findOne({ where: { id } });
    if (!match) throw new NotFoundException('Match request not found.');
    if (userId && match.receiverId !== userId) {
      throw new ForbiddenException('Only the receiver can respond to this match request.');
    }

    if (action === 'accept') {
      // The receiver is the actor here. If the other member has exhausted
      // their allowance, enrichMatches keeps this new match blurred for them.
      if (userId) await this.assertMatchCapacity(userId);
      match.status = MatchStatus.MATCHED;
      match.senderLiked = true;
      match.receiverLiked = true;
      return this.matchesRepository.save(match);
    }

    match.status = MatchStatus.DECLINED;
    match.senderLiked = false;
    match.receiverLiked = false;
    return this.matchesRepository.save(match);
  }

  async delete(id: string, userId?: string): Promise<{ deleted: boolean }> {
    const match = await this.matchesRepository.findOne({ where: { id } });
    if (match) {
      if (userId && match.senderId !== userId && match.receiverId !== userId) {
        throw new ForbiddenException('You are not part of this match.');
      }
      await this.matchesRepository.remove(match);
    }
    return { deleted: true };
  }

  async deletePendingRequest(id: string, senderId: string): Promise<{ deleted: boolean }> {
    const match = await this.matchesRepository.findOne({ where: { id } });
    if (!match) throw new NotFoundException('Pending request not found.');
    if (match.senderId !== senderId) {
      throw new ForbiddenException('Only the sender can delete this request.');
    }
    if (match.status !== MatchStatus.PENDING) {
      throw new BadRequestException('Only pending requests can be deleted.');
    }

    await this.matchesRepository.remove(match);
    return { deleted: true };
  }

  /**
   * Opens a free chat with any profile, no mutual like needed. The pair's
   * relation becomes MATCHED (the app's conversation record) so it shows up
   * in Messages for both users. Returns the conversation id.
   */
  async startChat(userId: string, otherUserId: string): Promise<{ id: string }> {
    if (!otherUserId || otherUserId === userId) throw new BadRequestException('Choose another profile to chat with.');
    const other = await this.userRepo.findOne({ where: { id: otherUserId, role: 'user' }, select: ['id'] });
    if (!other) throw new NotFoundException('Profile not found.');

    const existing = await this.findExisting(userId, otherUserId);
    if (existing?.status === MatchStatus.BLOCKED) throw new ForbiddenException('This chat is blocked.');

    const relation = existing || this.matchesRepository.create({ senderId: userId, receiverId: otherUserId });
    if (relation.status !== MatchStatus.MATCHED) relation.status = MatchStatus.MATCHED;
    if (relation.hiddenFromChatForUserIds) {
      try {
        const hidden = (JSON.parse(relation.hiddenFromChatForUserIds) as unknown[]).map(String).filter((id) => id !== userId);
        relation.hiddenFromChatForUserIds = hidden.length ? JSON.stringify(hidden) : null;
      } catch {
        relation.hiddenFromChatForUserIds = null;
      }
    }
    const saved = await this.matchesRepository.save(relation);
    return { id: saved.id };
  }

}

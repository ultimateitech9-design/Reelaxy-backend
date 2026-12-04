import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../users/user.entity';
import { AccountHistory, AccountHistoryAction, AccountHistoryActor } from './account-history.entity';

export type HistoryActor = { type: AccountHistoryActor; id?: string | null; name?: string | null };
type Target = { id: string; name?: string | null; email?: string | null };

/** The signed-in person as a history actor (a member, or a staff role). */
export function actorFrom(req: any): HistoryActor {
  const role = String(req?.user?.role || 'user');
  const type = (['super_admin', 'admin', 'support', 'sales'].includes(role) ? role : 'user') as AccountHistoryActor;
  return { type, id: req?.user?.userId ?? null, name: type === 'user' ? null : req?.user?.email ?? null };
}

/** A coordinator (agent) from CoordinatorGuard as a history actor. */
export function coordinatorActor(req: any): HistoryActor {
  const coordinator = req?.coordinator;
  return { type: 'coordinator', id: coordinator?.id ?? null, name: coordinator ? `${coordinator.name} (${coordinator.email})` : null };
}

const GUEST_EMAIL = /@guest\.reelaxy\.invalid$/i;

/** Readable labels for changed profile fields. */
const FIELD_LABELS: Record<string, string> = {
  birthDate: 'date of birth', personalityWords: 'personality', spokenLanguages: 'languages', relationshipGoal: 'relationship goal',
  locationLatitude: 'location', locationLongitude: 'location', avatarUrl: 'avatar', isVerified: 'verified badge', allowDirectCalls: 'incoming calls',
};

/** Fields that change on their own (preferences, read markers) and are not account edits. */
const IGNORED_FIELDS = new Set(['darkMode', 'language', 'photosVisibleToNonMatches', 'notificationsClearedAt', 'callsSeenAt', 'lastSeen', 'onboardingCompleted', 'updatedAt', 'locationAccuracy', 'kycLivePhoto', 'kycMatched', 'kycMatchScore', 'kycVerifiedAt', 'password']);

@Injectable()
export class AccountHistoryService {
  private readonly logger = new Logger(AccountHistoryService.name);

  constructor(
    @InjectRepository(AccountHistory) private readonly history: Repository<AccountHistory>,
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  /** Names of fields in `changes` whose value differs from `before` (ignores noise fields). */
  changedFields(before: Record<string, unknown>, changes: Record<string, unknown>) {
    const same = (a: unknown, b: unknown) => {
      if (a instanceof Date || b instanceof Date) return new Date(a as any).getTime() === new Date(b as any).getTime();
      return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    };
    const fields = Object.keys(changes).filter((key) => changes[key] !== undefined && !IGNORED_FIELDS.has(key) && !same(before[key], changes[key]));
    return [...new Set(fields.map((key) => FIELD_LABELS[key] || key))];
  }

  /** Never throws: history must not break the action it records. */
  async record(target: Target, action: AccountHistoryAction, actor: HistoryActor, extra: { fields?: string[]; details?: string } = {}) {
    try {
      if (action === 'edited' && extra.fields && !extra.fields.length) return;
      let { name, email } = target;
      if (name === undefined || email === undefined) {
        const user = await this.users.findOne({ where: { id: target.id }, select: ['id', 'name', 'email'] });
        name ??= user?.name; email ??= user?.email;
      }
      await this.history.insert({
        userId: target.id,
        userName: String(name || 'Unknown').slice(0, 150),
        userEmail: email && !GUEST_EMAIL.test(email) ? email.slice(0, 255) : email ? 'Guest account' : null,
        action,
        fields: extra.fields?.length ? extra.fields.slice(0, 40) : null,
        details: extra.details?.slice(0, 500) || null,
        actorType: actor.type,
        actorId: actor.id ?? null,
        // A member acting on their own account is shown by their name.
        actorName: (actor.name || (actor.type === 'user' && actor.id === target.id ? name : null))?.slice(0, 255) || null,
      });
    } catch (error) {
      this.logger.warn(`Account history not saved: ${error instanceof Error ? error.message : error}`);
    }
  }

  async list(query: { page?: number; action?: string; actor?: string; search?: string }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = 50;
    const qb = this.history.createQueryBuilder('h').orderBy('h.createdAt', 'DESC');
    if (query.action && query.action !== 'all') qb.andWhere('h.action = :action', { action: query.action });
    if (query.actor && query.actor !== 'all') {
      if (query.actor === 'staff') qb.andWhere("h.actorType IN ('super_admin', 'admin', 'support', 'sales')");
      else qb.andWhere('h.actorType = :actor', { actor: query.actor });
    }
    const term = query.search?.trim().toLowerCase();
    if (term) qb.andWhere('(LOWER(h.userName) LIKE :term OR LOWER(h.userEmail) LIKE :term OR h.userId = :exact OR LOWER(h.actorName) LIKE :term)', { term: `%${term}%`, exact: term });
    const [rows, total] = await qb.skip((page - 1) * limit).take(limit).getManyAndCount();
    return { rows, total, page, hasMore: page * limit < total };
  }
}

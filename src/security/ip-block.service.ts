import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { BlockedIp } from './blocked-ip.entity';
import { User } from '../users/user.entity';
import { normalizeIp } from '../common/client-ip';

const CACHE_MS = 10_000;
export const IP_BLOCKED_MESSAGE = 'Access from your network has been blocked. Contact support if you think this is a mistake.';

@Injectable()
export class IpBlockService {
  private cache = new Set<string>();
  private loadedAt = 0;
  private loading: Promise<void> | null = null;

  constructor(
    @InjectRepository(BlockedIp) private readonly blocked: Repository<BlockedIp>,
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  private async refresh(force = false) {
    if (!force && Date.now() - this.loadedAt < CACHE_MS) return;
    if (!this.loading) {
      this.loading = this.blocked.find({ select: ['ip'] })
        .then((rows) => { this.cache = new Set(rows.map((row) => row.ip)); this.loadedAt = Date.now(); })
        .catch(() => { /* keep the last list if the database is briefly unavailable */ })
        .finally(() => { this.loading = null; });
    }
    await this.loading;
  }

  async isBlocked(ip: string | null | undefined): Promise<boolean> {
    const value = normalizeIp(ip);
    if (!value || value === 'unknown') return false;
    await this.refresh();
    return this.cache.has(value);
  }

  async assertAllowed(ip: string | null | undefined) {
    if (await this.isBlocked(ip)) throw new ForbiddenException(IP_BLOCKED_MESSAGE);
  }

  async list() {
    const rows = await this.blocked.find({ order: { createdAt: 'DESC' }, take: 500 });
    const counts = await this.accountCounts(rows.map((row) => row.ip));
    return rows.map((row) => ({ ...row, accounts: counts.get(row.ip) ?? 0 }));
  }

  /** Accounts that signed up or last logged in from each IP. */
  async accountCounts(ips: string[]) {
    const unique = [...new Set(ips.filter(Boolean))];
    const counts = new Map<string, number>();
    if (!unique.length) return counts;
    const rows: Array<{ ip: string; n: string }> = await this.users.query(
      `SELECT ip, COUNT(DISTINCT id) AS n FROM (
         SELECT id, signupIp AS ip FROM users WHERE signupIp IN (?)
         UNION ALL SELECT id, lastLoginIp AS ip FROM users WHERE lastLoginIp IN (?)
       ) t GROUP BY ip`, [unique, unique]);
    for (const row of rows) counts.set(row.ip, Number(row.n));
    return counts;
  }

  async block(ipInput: string, reason: string | undefined, blockedBy: string, requesterIp: string) {
    const ip = normalizeIp(ipInput);
    if (!ip || ip === 'unknown' || !/^[0-9a-fA-F:.]+$/.test(ip)) throw new BadRequestException('Enter a valid IP address.');
    if (ip === normalizeIp(requesterIp)) throw new BadRequestException('This is your own IP address. Blocking it would lock you out.');
    if (await this.blocked.existsBy({ ip })) throw new ConflictException('This IP is already blocked.');
    const row = await this.blocked.save(this.blocked.create({ ip, reason: reason?.trim().slice(0, 255) || null, blockedBy: blockedBy.slice(0, 255) }));
    await this.refresh(true);
    return row;
  }

  async unblock(id: string) {
    const row = await this.blocked.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Blocked IP not found.');
    await this.blocked.delete(row.id);
    await this.refresh(true);
    return { unblocked: row.ip };
  }
}

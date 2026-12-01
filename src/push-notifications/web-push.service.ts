import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as webpush from 'web-push';
import { WebPushSubscription } from './web-push-subscription.entity';

export type WebPushPayload = {
  /** "call" (ringing), "missed_call" or "message" — the service worker picks the layout. */
  type: 'call' | 'missed_call' | 'message';
  title: string;
  body: string;
  /** Page to open when the notification is clicked. */
  url: string;
  /** Same tag replaces the earlier notification (ringing -> missed). */
  tag?: string;
  icon?: string | null;
  callId?: string;
};

/**
 * Standard Web Push (VAPID). Works in Chrome, Edge, Firefox and installed
 * iPhone web apps, with no third-party account. Keys: VAPID_PUBLIC_KEY,
 * VAPID_PRIVATE_KEY, VAPID_SUBJECT in the backend env.
 */
@Injectable()
export class WebPushService implements OnModuleInit {
  private readonly logger = new Logger(WebPushService.name);
  private configured = false;

  constructor(@InjectRepository(WebPushSubscription) private readonly subs: Repository<WebPushSubscription>) {}

  onModuleInit() {
    const publicKey = process.env.VAPID_PUBLIC_KEY?.trim();
    const privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
    const subject = process.env.VAPID_SUBJECT?.trim() || 'mailto:support@reelaxy.com';
    if (!publicKey || !privateKey) {
      this.logger.warn('VAPID keys are not configured: browser call alerts are disabled.');
      return;
    }
    try {
      webpush.setVapidDetails(subject, publicKey, privateKey);
      this.configured = true;
    } catch (error) {
      this.logger.error(`Invalid VAPID keys: ${error instanceof Error ? error.message : error}`);
    }
  }

  publicKey() {
    return { publicKey: this.configured ? process.env.VAPID_PUBLIC_KEY!.trim() : null };
  }

  async subscribe(userId: string, input: { endpoint?: string; keys?: { p256dh?: string; auth?: string } }, userAgent?: string) {
    const endpoint = String(input?.endpoint || '').trim();
    const p256dh = String(input?.keys?.p256dh || '').trim();
    const auth = String(input?.keys?.auth || '').trim();
    if (!/^https:\/\//.test(endpoint) || endpoint.length > 700 || !p256dh || p256dh.length > 200 || !auth || auth.length > 100) {
      throw new BadRequestException('Invalid push subscription.');
    }
    const existing = await this.subs.findOne({ where: { endpoint } });
    if (existing) {
      await this.subs.update(existing.id, { userId, p256dh, auth, userAgent: userAgent?.slice(0, 200) ?? null });
    } else {
      await this.subs.insert({ userId, endpoint, p256dh, auth, userAgent: userAgent?.slice(0, 200) ?? null });
    }
    // Keep the newest few per user (old browsers/devices pile up otherwise).
    const all = await this.subs.find({ where: { userId }, order: { updatedAt: 'DESC' }, select: ['id'] });
    if (all.length > 8) await this.subs.delete(all.slice(8).map((s) => s.id));
    return { subscribed: true };
  }

  async unsubscribe(userId: string, endpoint?: string) {
    if (!endpoint) return { unsubscribed: 0 };
    const result = await this.subs.delete({ userId, endpoint: String(endpoint) });
    return { unsubscribed: result.affected || 0 };
  }

  /** Send to every browser of a user. Never throws: alerts must not break calls. */
  async sendToUser(userId: string, payload: WebPushPayload, ttlSeconds = 45) {
    if (!this.configured) return { sent: 0 };
    const subs = await this.subs.find({ where: { userId } }).catch(() => []);
    let sent = 0;
    await Promise.all(subs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          JSON.stringify(payload),
          { TTL: ttlSeconds, urgency: payload.type === 'call' ? 'high' : 'normal', topic: payload.tag?.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || undefined },
        );
        sent++;
      } catch (error: any) {
        // 404/410: the browser dropped this subscription.
        if (error?.statusCode === 404 || error?.statusCode === 410) await this.subs.delete(sub.id).catch(() => undefined);
        else this.logger.warn(`Web push failed (${error?.statusCode ?? 'error'}) for user ${userId}`);
      }
    }));
    return { sent };
  }
}

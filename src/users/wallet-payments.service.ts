import { BadGatewayException, BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { PayoutsService } from '../payouts/payouts.service';
import { Coordinator } from '../coordinators/coordinator.entity';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac, timingSafeEqual } from 'crypto';
import { request as httpsRequest } from 'https';
import { DataSource, EntityManager, LessThan, MoreThanOrEqual, Repository } from 'typeorm';
import { Coupon } from '../payments/coupon.entity';
import { CoinTransaction } from './coin-transaction.entity';
import { User } from './user.entity';
import { PlatformSetting } from '../platform/platform-setting.entity';
import { DEFAULT_DIRECT_CALL_SETTINGS } from '../direct-calls/direct-calls.service';

/** Smallest "custom amount" recharge; the fixed coin packs can be cheaper. */
export const MIN_CUSTOM_RECHARGE_COINS = 1000;

/** A checkout left open this long without payment is marked cancelled. */
const ABANDONED_RECHARGE_MINUTES = 30;

@Injectable()
export class WalletPaymentsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WalletPaymentsService.name);
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(CoinTransaction) private readonly transactions: Repository<CoinTransaction>,
    private readonly dataSource: DataSource,
    private readonly payouts: PayoutsService,
  ) {}

  onModuleInit() {
    void this.cancelAbandonedRecharges();
    this.cleanupTimer = setInterval(() => void this.cancelAbandonedRecharges(), 10 * 60_000);
    this.cleanupTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
  }

  /** Recharges the user started but never paid (closed checkout, went back, closed the tab). */
  private async cancelAbandonedRecharges() {
    try {
      const cutoff = new Date(Date.now() - ABANDONED_RECHARGE_MINUTES * 60_000);
      const result = await this.transactions.update({ type: 'recharge', status: 'pending', createdAt: LessThan(cutoff) }, { status: 'cancelled' });
      if (result.affected) this.logger.log(`Marked ${result.affected} unpaid recharge(s) as cancelled.`);
    } catch (error) {
      this.logger.warn(`Could not clean up unpaid recharges: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * The user closed the Razorpay window without paying. Asks Razorpay first, so a
   * payment that did go through is never marked cancelled.
   */
  async cancelRecharge(userId: string, orderId: string) {
    if (!orderId) throw new BadRequestException('orderId is required.');
    const transaction = await this.transactions.findOne({ where: { gatewayOrderId: orderId, userId, type: 'recharge' } });
    if (!transaction) throw new NotFoundException('Recharge payment was not found.');
    if (transaction.status !== 'pending') return { cancelled: false, status: transaction.status };
    const payments = await this.gateway(`/orders/${encodeURIComponent(orderId)}/payments`, this.credentials()).catch(() => null);
    if (!payments) return { cancelled: false, status: transaction.status };
    const paid = (payments.items || []).some((payment: any) => payment?.status === 'captured' || payment?.status === 'authorized');
    if (paid) return { cancelled: false, status: transaction.status };
    const result = await this.transactions.update({ id: transaction.id, status: 'pending' }, { status: 'cancelled' });
    return { cancelled: Boolean(result.affected), status: result.affected ? 'cancelled' : transaction.status };
  }

  private coinPricePaise() { return Math.max(1, Number(process.env.COIN_PRICE_PAISE || 100)); }
  private withdrawalValuePaise() { return Math.max(1, Number(process.env.COIN_WITHDRAWAL_VALUE_PAISE || 100)); }
  private credentials() {
    const keyId = process.env.RAZORPAY_KEY_ID?.trim(); const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
    if (!keyId || !keySecret || keyId.includes('replace_me')) throw new ServiceUnavailableException('Razorpay payment gateway is not configured.');
    return { keyId, keySecret };
  }
  private payoutCredentials() {
    // RazorpayX normally uses the same Razorpay API keys once RazorpayX is
    // enabled for the merchant account. Dedicated RazorpayX names remain
    // supported for accounts that use separate credentials.
    const keyId = process.env.RAZORPAYX_KEY_ID?.trim() || process.env.RAZORPAY_KEY_ID?.trim();
    const keySecret = process.env.RAZORPAYX_KEY_SECRET?.trim() || process.env.RAZORPAY_KEY_SECRET?.trim();
    const accountNumber = process.env.RAZORPAYX_ACCOUNT_NUMBER?.trim() || process.env.RAZORPAY_ACCOUNT_NUMBER?.trim();
    if (!keyId || !keySecret || !accountNumber || keyId.includes('replace_me') || accountNumber.includes('replace_me')) {
      throw new ServiceUnavailableException('Withdrawals are not live yet. Configure the approved RazorpayX payout account on the server.');
    }
    return { keyId, keySecret, accountNumber };
  }
  private gateway(path: string, credentials: { keyId: string; keySecret: string }, method = 'GET', body?: unknown): Promise<any> {
    const raw = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = httpsRequest({ hostname: 'api.razorpay.com', path: `/v1${path}`, method, headers: { Authorization: `Basic ${Buffer.from(`${credentials.keyId}:${credentials.keySecret}`).toString('base64')}`, 'Content-Type': 'application/json', ...(raw ? { 'Content-Length': Buffer.byteLength(raw) } : {}) } }, (res) => {
        const chunks: Buffer[] = []; res.on('data', (chunk: Buffer) => chunks.push(chunk)); res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8'); let response: any = {}; try { response = text ? JSON.parse(text) : {}; } catch {}
          if ((res.statusCode || 500) < 200 || (res.statusCode || 500) >= 300) return reject(new BadGatewayException(response?.error?.description || 'Payment gateway request failed.'));
          resolve(response);
        });
      });
      req.setTimeout(15000, () => req.destroy(new Error('Payment gateway timeout'))); req.on('error', () => reject(new BadGatewayException('Could not connect to the payment gateway.'))); if (raw) req.write(raw); req.end();
    });
  }
  private validSignature(expected: string, received: string) { const a = Buffer.from(expected); const b = Buffer.from(received || ''); return a.length === b.length && timingSafeEqual(a, b); }

  /**
   * Checks a wallet coupon ('coins' type). The buyer pays less and still gets
   * every coin of the pack. A checkout started in the last 30 minutes holds
   * one use of a limited coupon.
   */
  private async walletCoupon(rawCode: string | undefined, manager: EntityManager, lock = false) {
    const code = String(rawCode || '').trim().toUpperCase();
    if (!code) return null;
    const coupon = await manager.getRepository(Coupon).findOne({ where: { code }, ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}) });
    if (!coupon || !coupon.active) throw new BadRequestException('Invalid or inactive coupon code.');
    if (coupon.applicablePlan !== 'coins') throw new BadRequestException('This coupon is not valid for coin recharges.');
    if (coupon.expiresAt && coupon.expiresAt <= new Date()) throw new BadRequestException('This coupon has expired.');
    if (coupon.maxUses !== null) {
      const pending = await manager.getRepository(CoinTransaction).count({ where: { type: 'recharge', status: 'pending', couponCode: code, createdAt: MoreThanOrEqual(new Date(Date.now() - 30 * 60_000)) } });
      if (coupon.usedCount >= coupon.maxUses) throw new BadRequestException('This coupon usage limit has been reached.');
      if (coupon.usedCount + pending >= coupon.maxUses) throw new BadRequestException('This coupon is in use by another checkout. Try again in a few minutes.');
    }
    return coupon;
  }

  async validateCoupon(rawCode: string) {
    const coupon = await this.walletCoupon(rawCode, this.dataSource.manager);
    if (!coupon) throw new BadRequestException('Enter a coupon code.');
    return { code: coupon.code, discountPercent: coupon.discountPercent };
  }

  async createRechargeOrder(userId: string, amount: number, couponCode?: string) {
    const coins = Number(amount); if (!Number.isInteger(coins) || coins < 10 || coins > 100000) throw new BadRequestException('Recharge between 10 and 100000 coins.');
    if (coins < MIN_CUSTOM_RECHARGE_COINS) {
      const setting = await this.dataSource.getRepository(PlatformSetting).findOne({ where: { key: 'direct_calls' } });
      const packs = Array.isArray((setting?.value as any)?.packs) ? (setting!.value as any).packs.map(Number) : DEFAULT_DIRECT_CALL_SETTINGS.packs;
      if (!packs.includes(coins)) throw new BadRequestException(`Custom recharge must be at least ₹${MIN_CUSTOM_RECHARGE_COINS}.`);
    }
    const user = await this.users.findOne({ where: { id: userId } }); if (!user) throw new NotFoundException('User not found.');
    const fullPaise = coins * this.coinPricePaise();
    const transaction = await this.dataSource.transaction(async (manager) => {
      const coupon = await this.walletCoupon(couponCode, manager, true);
      // Whole rupees, so the price matches what the wallet page shows.
      const discountPaise = coupon ? Math.min(fullPaise - 100, Math.floor((fullPaise * coupon.discountPercent) / 10000) * 100) : 0;
      return manager.getRepository(CoinTransaction).save(manager.getRepository(CoinTransaction).create({ type: 'recharge', status: 'pending', userId, senderId: null, receiverId: null, grossCoins: coins, userCoins: coins, platformCoins: 0, amountPaise: fullPaise - discountPaise, couponCode: coupon?.code ?? null, discountPaise, label: coupon ? `Razorpay wallet recharge · coupon ${coupon.code}` : 'Razorpay wallet recharge', payoutAccount: null, gatewayOrderId: null, gatewayPaymentId: null, gatewayPayoutId: null }));
    });
    const amountPaise = transaction.amountPaise!;
    try {
      const order = await this.gateway('/orders', this.credentials(), 'POST', { amount: amountPaise, currency: 'INR', receipt: transaction.id, notes: { walletTransactionId: transaction.id, userId, coins: String(coins), coupon: transaction.couponCode || '' } });
      transaction.gatewayOrderId = order.id; await this.transactions.save(transaction);
      return { keyId: this.credentials().keyId, orderId: order.id, amount: amountPaise, originalAmount: fullPaise, discountAmount: transaction.discountPaise, currency: 'INR', coins, customer: { name: user.name, email: user.email } };
    } catch (error) { transaction.status = 'rejected'; await this.transactions.save(transaction); throw error; }
  }

  async verifyRecharge(userId: string, body: { razorpay_order_id?: string; razorpay_payment_id?: string; razorpay_signature?: string }) {
    const orderId = body.razorpay_order_id || ''; const paymentId = body.razorpay_payment_id || ''; const signature = body.razorpay_signature || '';
    if (!orderId || !paymentId || !signature) throw new BadRequestException('Incomplete payment response.');
    const transaction = await this.transactions.findOne({ where: { gatewayOrderId: orderId, userId, type: 'recharge' } });
    if (!transaction) throw new NotFoundException('Recharge payment was not found.');
    const expected = createHmac('sha256', this.credentials().keySecret).update(`${orderId}|${paymentId}`).digest('hex');
    if (!this.validSignature(expected, signature)) throw new BadRequestException('Invalid payment signature.');
    const payment = await this.gateway(`/payments/${paymentId}`, this.credentials());
    if (payment.order_id !== orderId || payment.amount !== transaction.amountPaise || payment.currency !== 'INR') throw new BadRequestException('Payment details do not match this recharge.');
    if (payment.status === 'authorized') await this.gateway(`/payments/${paymentId}/capture`, this.credentials(), 'POST', { amount: transaction.amountPaise, currency: 'INR' });
    return this.completeRecharge(transaction.id, paymentId);
  }

  private async completeRecharge(transactionId: string, paymentId: string) {
    return this.dataSource.transaction(async (manager) => {
      const transaction = await manager.getRepository(CoinTransaction).findOne({ where: { id: transactionId }, lock: { mode: 'pessimistic_write' } });
      if (!transaction) throw new NotFoundException('Recharge transaction was not found.');
      if (transaction.status === 'completed') return { success: true, coinBalance: (await manager.getRepository(User).findOne({ where: { id: transaction.userId! } }))?.coinBalance || 0 };
      // A checkout marked cancelled can still be paid late (slow UPI); the signature was verified, so credit it.
      if (transaction.status !== 'pending' && !(transaction.type === 'recharge' && transaction.status === 'cancelled')) throw new BadRequestException('This recharge can no longer be completed.');
      const user = await manager.getRepository(User).findOne({ where: { id: transaction.userId! }, lock: { mode: 'pessimistic_write' } }); if (!user) throw new NotFoundException('User not found.');
      user.coinBalance += transaction.userCoins; transaction.gatewayPaymentId = paymentId; transaction.status = 'completed'; await manager.getRepository(User).save(user); await manager.getRepository(CoinTransaction).save(transaction);
      if (transaction.couponCode) {
        const coupon = await manager.getRepository(Coupon).findOne({ where: { code: transaction.couponCode }, lock: { mode: 'pessimistic_write' } });
        if (coupon) { coupon.usedCount++; if (coupon.maxUses !== null && coupon.usedCount >= coupon.maxUses) coupon.active = false; await manager.getRepository(Coupon).save(coupon); }
      }
      return { success: true, coinsAdded: transaction.userCoins, coinBalance: user.coinBalance };
    });
  }

  /** Kept for older clients; same rules as POST /wallet/withdrawals. */
  async requestWithdrawal(userId: string, amount: number, payout: Record<string, string>) {
    return this.payouts.requestWithdrawal('user', userId, { coins: amount, payout });
  }

  private async rejectWithdrawal(id: string) { await this.dataSource.transaction(async (manager) => { const tx = await manager.getRepository(CoinTransaction).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } }); if (!tx || tx.status !== 'pending') return; const user = tx.userId ? await manager.getRepository(User).findOne({ where: { id: tx.userId }, lock: { mode: 'pessimistic_write' } }) : null; if (user) { user.earnedCoinBalance += tx.grossCoins; await manager.getRepository(User).save(user); } else if (tx.coordinatorId) { const coordinator = await manager.getRepository(Coordinator).findOne({ where: { id: tx.coordinatorId }, lock: { mode: 'pessimistic_write' } }); if (coordinator) { coordinator.earnedCoinBalance += tx.grossCoins; await manager.getRepository(Coordinator).save(coordinator); } } tx.status = 'rejected'; await manager.getRepository(CoinTransaction).save(tx); }); }

  async handleWebhook(raw: Buffer | undefined, body: any, signature?: string) {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim(); if (!secret || !raw || !signature) throw new BadRequestException('Webhook verification is not configured.');
    const expected = createHmac('sha256', secret).update(raw).digest('hex'); if (!this.validSignature(expected, signature)) throw new BadRequestException('Invalid webhook signature.');
    const event = String(body?.event || ''); const payout = body?.payload?.payout?.entity;
    if (payout?.reference_id && event.startsWith('payout.')) { const tx = await this.transactions.findOne({ where: { id: payout.reference_id, type: 'withdrawal' } }); if (tx) { if (payout.id) { tx.gatewayPayoutId = payout.id; await this.transactions.save(tx); } if (event === 'payout.processed') { tx.status = 'completed'; await this.transactions.save(tx); } if (event === 'payout.failed' || event === 'payout.reversed') await this.rejectWithdrawal(tx.id); } }
    return { received: true };
  }
}

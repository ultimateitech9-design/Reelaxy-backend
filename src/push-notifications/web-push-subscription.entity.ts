import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** A browser's Web Push subscription (so calls can ring when the site is closed). */
@Entity('web_push_subscriptions')
@Index('IDX_web_push_subscriptions_user', ['userId'])
export class WebPushSubscription {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'char', length: 36 }) userId: string;
  @Index('UQ_web_push_subscriptions_endpoint', { unique: true })
  @Column({ type: 'varchar', length: 700, charset: 'ascii', collation: 'ascii_bin' }) endpoint: string;
  @Column({ type: 'varchar', length: 200 }) p256dh: string;
  @Column({ type: 'varchar', length: 100 }) auth: string;
  @Column({ type: 'varchar', length: 200, nullable: true }) userAgent: string | null;
  @CreateDateColumn() createdAt: Date;
  @UpdateDateColumn() updatedAt: Date;
}

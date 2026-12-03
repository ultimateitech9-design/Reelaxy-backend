import {
  Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn,
} from 'typeorm';

export type UserPlan = 'free' | 'gold' | 'platinum';
export type UserRole = 'user' | 'admin' | 'super_admin' | 'marketing' | 'sales' | 'support';
export type UserStatus = 'active' | 'deactivated' | 'suspended' | 'banned' | 'pending_verification';

@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'createdByAgentId', type: 'varchar', length: 36, nullable: true })
  createdByCoordinatorId: string | null;

  // Latest primary-email change made by a user whose account was created by an coordinator.
  @Column({ name: 'agentEmailChangedAt', nullable: true, type: 'datetime' })
  coordinatorEmailChangedAt: Date | null;

  @Column({ length: 150 })
  name: string;

  @Column({ unique: true, length: 255 })
  email: string;

  @Column({ type: 'varchar', nullable: true, length: 30 })
  phone: string | null;

  @Column({ select: false }) // Never returned in queries by default
  password: string;

  @Column({ nullable: true, type: 'date' })
  birthDate: Date;

  @Column({ nullable: true, length: 30 })
  gender: string;

  // Virtual getter for Age
  get age(): number | null {
    if (!this.birthDate) return null;
    const today = new Date();
    const birthDate = new Date(this.birthDate);
    let age = today.getFullYear() - birthDate.getFullYear();
    const m = today.getMonth() - birthDate.getMonth();
    if (m < 0 || (m === 0 && today.getDate() < birthDate.getDate())) {
      age--;
    }
    return age;
  }

  // ─── Extended profile fields ──────────────────────────────────────────────

  @Column({ nullable: true, length: 100 })
  religion: string;

  @Column({ nullable: true, length: 150 })
  profession: string;

  @Column({ nullable: true, length: 20 })
  height: string;

  @Column({ nullable: true, length: 150 })
  city: string;

  @Column({ nullable: true, length: 30 })
  relationshipGoal: string;

  @Column({ nullable: true, length: 20 })
  zodiac: string;

  @Column({ nullable: true, type: 'double' })
  locationLatitude: number;

  @Column({ nullable: true, type: 'double' })
  locationLongitude: number;

  @Column({ type: 'json', nullable: true })
  interests: string[];

  /** Languages the member speaks, e.g. ["Hindi", "English"]. */
  @Column({ type: 'json', nullable: true })
  spokenLanguages: string[] | null;

  /** Referral program: this user's share code, who invited them, and when the reward was paid. */
  @Column({ type: 'varchar', length: 16, nullable: true, unique: true })
  referralCode: string | null;

  @Column({ type: 'char', length: 36, nullable: true })
  referredById: string | null;

  @Column({ type: 'datetime', nullable: true })
  referralRewardedAt: Date | null;

  @Column({ type: 'json', nullable: true })
  personalityWords: string[];

  @Column({ nullable: true, length: 500 })
  bio: string;

  @Column({ type: 'json', nullable: true })
  photos: string[];

  @Column({ type: 'longtext', nullable: true })
  kycLivePhoto: string;

  @Column({ default: false })
  kycMatched: boolean;

  @Column({ nullable: true, type: 'int' })
  kycMatchScore: number;

  @Column({ nullable: true, type: 'timestamp' })
  kycVerifiedAt: Date;

  // Virtual getter for backward compatibility
  get avatarUrl(): string | null {
    return this.photos && this.photos.length > 0 ? this.photos[0] : null;
  }

  @Column({ type: 'json', nullable: true })
  hobbies: string[];

  // ─── Subscription & status ────────────────────────────────────────────────

  @Column({ type: 'enum', enum: ['free', 'gold', 'platinum'], default: 'free' })
  plan: UserPlan;

  @Column({ nullable: true, type: 'datetime' })
  planExpiresAt: Date;

  @Column({ type: 'enum', enum: ['active', 'deactivated', 'suspended', 'banned', 'pending_verification'], default: 'active' })
  status: UserStatus;

  @Column({
    type: 'enum',
    enum: ['user', 'admin', 'super_admin', 'marketing', 'sales', 'support'],
    default: 'user',
  })
  role: UserRole;

  @Column({ default: false })
  isVerified: boolean;

  @Column({ nullable: true, type: 'timestamp' })
  emailVerifiedAt: Date;

  @Column({ default: false })
  onboardingCompleted: boolean;

  /** One-tap guest account: no email/password from the user; deactivated on logout. */
  @Column({ default: false })
  isGuest: boolean;

  // ─── Settings & Presence ──────────────────────────────────────────────────

  @Column({ default: false })
  isOnline: boolean;

  @Column({ nullable: true, type: 'timestamp' })
  lastSeen: Date;

  @Column({ default: true })
  showOnlineStatus: boolean;

  @Column({ default: true })
  showDistance: boolean;

  @Column({ default: true })
  photosVisibleToNonMatches: boolean;

  @Column({ default: false })
  onlyShowVerifiedProfiles: boolean;

  @Column({ default: true })
  notifyMessages: boolean;

  @Column({ default: true })
  notifyMatches: boolean;

  @Column({ default: true })
  notifyPush: boolean;

  @Column({ nullable: true, type: 'datetime' })
  notificationsClearedAt: Date | null;

  /** Missed calls after this time show a dot on Calls and in the bell. */
  @Column({ nullable: true, type: 'datetime' })
  callsSeenAt: Date | null;

  @Column({ type: 'int', unsigned: true, default: 0 })
  coinBalance: number;

  @Column({ type: 'int', unsigned: true, default: 0 })
  earnedCoinBalance: number;

  /** When false, only matched users can call this user (no paid direct calls). */
  @Column({ type: 'boolean', default: true })
  allowDirectCalls: boolean;

  @Column({ default: false })
  darkMode: boolean;

  @Column({ default: 'en', length: 10 })
  language: string;

  /** IP the account was created from (guest, email or Google sign-up). */
  @Column({ type: 'varchar', length: 64, nullable: true, select: false })
  signupIp: string | null;

  /** IP of the most recent login. */
  @Column({ type: 'varchar', length: 64, nullable: true, select: false })
  lastLoginIp: string | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}

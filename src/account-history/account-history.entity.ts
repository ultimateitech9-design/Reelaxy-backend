import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type AccountHistoryAction = 'edited' | 'deleted' | 'status' | 'photos' | 'email' | 'made_permanent' | 'unlinked';
export type AccountHistoryActor = 'user' | 'super_admin' | 'admin' | 'support' | 'sales' | 'coordinator' | 'system';

/**
 * Who changed or deleted a member account, and what changed. Names are stored
 * as snapshots so the row stays readable after the account is deleted.
 */
@Entity('account_history')
@Index(['userId', 'createdAt'])
@Index(['action', 'createdAt'])
export class AccountHistory {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'char', length: 36 })
  userId: string;

  @Column({ type: 'varchar', length: 150 })
  userName: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  userEmail: string | null;

  @Column({ type: 'varchar', length: 24 })
  action: AccountHistoryAction;

  /** Changed field names, e.g. ["name", "city"]. */
  @Column({ type: 'json', nullable: true })
  fields: string[] | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  details: string | null;

  @Column({ type: 'varchar', length: 20 })
  actorType: AccountHistoryActor;

  @Column({ type: 'char', length: 36, nullable: true })
  actorId: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  actorName: string | null;

  @CreateDateColumn()
  createdAt: Date;
}

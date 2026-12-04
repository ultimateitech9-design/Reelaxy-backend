import { CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';

/** "Not interested": the target no longer appears in this member's Discover feed. */
@Entity('discovery_dismissals')
@Index(['targetId'])
export class DiscoveryDismissal {
  @PrimaryColumn({ type: 'char', length: 36 })
  userId: string;

  @PrimaryColumn({ type: 'char', length: 36 })
  targetId: string;

  @CreateDateColumn()
  createdAt: Date;
}

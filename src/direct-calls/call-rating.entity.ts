import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** A 1–5 star rating one person gives the other after an answered call. */
@Entity('call_ratings')
@Index('UQ_call_ratings_call_rater', ['callId', 'raterId'], { unique: true })
@Index('IDX_call_ratings_ratee', ['rateeId', 'createdAt'])
export class CallRating {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', length: 36 }) callId: string;
  @Column({ type: 'char', length: 36 }) raterId: string;
  @Column({ type: 'char', length: 36 }) rateeId: string;
  @Column({ type: 'tinyint', unsigned: true }) stars: number;
  @CreateDateColumn() createdAt: Date;
}

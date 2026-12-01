import { MigrationInterface, QueryRunner } from 'typeorm';

/** "Available for calls" switch on users, and 1–5 star ratings after calls. */
export class CallAvailabilityAndRatings1800000033000 implements MigrationInterface {
  name = 'CallAvailabilityAndRatings1800000033000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE `users` ADD `availableForCalls` tinyint NOT NULL DEFAULT 1');
    await queryRunner.query(`CREATE TABLE \`call_ratings\` (
      \`id\` varchar(36) NOT NULL,
      \`callId\` varchar(36) NOT NULL,
      \`raterId\` char(36) NOT NULL,
      \`rateeId\` char(36) NOT NULL,
      \`stars\` tinyint unsigned NOT NULL,
      \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      PRIMARY KEY (\`id\`),
      UNIQUE INDEX \`UQ_call_ratings_call_rater\` (\`callId\`, \`raterId\`),
      INDEX \`IDX_call_ratings_ratee\` (\`rateeId\`, \`createdAt\`)
    ) ENGINE=InnoDB`);
    await queryRunner.query('CREATE INDEX `IDX_video_calls_receiver_created` ON `video_calls` (`receiverId`, `createdAt`)');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX `IDX_video_calls_receiver_created` ON `video_calls`');
    await queryRunner.query('DROP TABLE `call_ratings`');
    await queryRunner.query('ALTER TABLE `users` DROP COLUMN `availableForCalls`');
  }
}

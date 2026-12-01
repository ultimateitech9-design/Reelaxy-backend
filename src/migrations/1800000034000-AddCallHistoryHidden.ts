import { MigrationInterface, QueryRunner } from 'typeorm';

/** Per-person "deleted from my call history" flags (the other person keeps their history). */
export class AddCallHistoryHidden1800000034000 implements MigrationInterface {
  name = 'AddCallHistoryHidden1800000034000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE `video_calls` ADD `hiddenForCaller` tinyint NOT NULL DEFAULT 0');
    await queryRunner.query('ALTER TABLE `video_calls` ADD `hiddenForReceiver` tinyint NOT NULL DEFAULT 0');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE `video_calls` DROP COLUMN `hiddenForReceiver`');
    await queryRunner.query('ALTER TABLE `video_calls` DROP COLUMN `hiddenForCaller`');
  }
}

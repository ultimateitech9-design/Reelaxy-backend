import { MigrationInterface, QueryRunner } from 'typeorm';

/** Keep each member's like independent of the shared chat/conversation state. */
export class AddIndependentLikes1800000036000 implements MigrationInterface {
  name = 'AddIndependentLikes1800000036000';
  async up(queryRunner: QueryRunner): Promise<void> {
    if (!await queryRunner.hasColumn('matches', 'senderLiked')) {
      await queryRunner.query('ALTER TABLE `matches` ADD `senderLiked` tinyint NOT NULL DEFAULT 0');
      await queryRunner.query("UPDATE `matches` SET `senderLiked` = 1 WHERE `status` IN ('PENDING','MATCHED') OR (`status` = 'BLOCKED' AND `statusBeforeBlock` IN ('PENDING','MATCHED'))");
    }
    if (!await queryRunner.hasColumn('matches', 'receiverLiked')) {
      await queryRunner.query('ALTER TABLE `matches` ADD `receiverLiked` tinyint NOT NULL DEFAULT 0');
      await queryRunner.query("UPDATE `matches` SET `receiverLiked` = 1 WHERE `status` = 'MATCHED' OR (`status` = 'BLOCKED' AND `statusBeforeBlock` = 'MATCHED')");
    }
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE `matches` DROP COLUMN `receiverLiked`');
    await queryRunner.query('ALTER TABLE `matches` DROP COLUMN `senderLiked`');
  }
}

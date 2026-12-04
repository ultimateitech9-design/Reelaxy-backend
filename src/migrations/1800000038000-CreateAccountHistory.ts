import { MigrationInterface, QueryRunner } from 'typeorm';

/** Who edited or deleted a member account (user, staff or coordinator). */
export class CreateAccountHistory1800000038000 implements MigrationInterface {
  name = 'CreateAccountHistory1800000038000';
  async up(queryRunner: QueryRunner): Promise<void> {
    if (await queryRunner.hasTable('account_history')) return;
    await queryRunner.query(`CREATE TABLE \`account_history\` (
      \`id\` varchar(36) NOT NULL,
      \`userId\` char(36) NOT NULL,
      \`userName\` varchar(150) NOT NULL,
      \`userEmail\` varchar(255) NULL,
      \`action\` varchar(24) NOT NULL,
      \`fields\` json NULL,
      \`details\` varchar(500) NULL,
      \`actorType\` varchar(20) NOT NULL,
      \`actorId\` char(36) NULL,
      \`actorName\` varchar(255) NULL,
      \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      INDEX \`IDX_account_history_user\` (\`userId\`, \`createdAt\`),
      INDEX \`IDX_account_history_action\` (\`action\`, \`createdAt\`),
      PRIMARY KEY (\`id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS `account_history`');
  }
}

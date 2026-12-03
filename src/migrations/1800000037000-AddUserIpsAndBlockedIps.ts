import { MigrationInterface, QueryRunner } from 'typeorm';

/** Sign-up / last-login IP on each account, and IPs blocked by the super admin. */
export class AddUserIpsAndBlockedIps1800000037000 implements MigrationInterface {
  name = 'AddUserIpsAndBlockedIps1800000037000';
  async up(queryRunner: QueryRunner): Promise<void> {
    if (!await queryRunner.hasColumn('users', 'signupIp')) {
      await queryRunner.query('ALTER TABLE `users` ADD `signupIp` varchar(64) NULL, ADD INDEX `IDX_users_signupIp` (`signupIp`)');
    }
    if (!await queryRunner.hasColumn('users', 'lastLoginIp')) {
      await queryRunner.query('ALTER TABLE `users` ADD `lastLoginIp` varchar(64) NULL, ADD INDEX `IDX_users_lastLoginIp` (`lastLoginIp`)');
    }
    if (!await queryRunner.hasTable('blocked_ips')) {
      await queryRunner.query(`CREATE TABLE \`blocked_ips\` (
        \`id\` varchar(36) NOT NULL,
        \`ip\` varchar(64) NOT NULL,
        \`reason\` varchar(255) NULL,
        \`blockedBy\` varchar(255) NULL,
        \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        UNIQUE INDEX \`IDX_blocked_ips_ip\` (\`ip\`),
        PRIMARY KEY (\`id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    }
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS `blocked_ips`');
    await queryRunner.query('ALTER TABLE `users` DROP COLUMN `lastLoginIp`, DROP COLUMN `signupIp`');
  }
}

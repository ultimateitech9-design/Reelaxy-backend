import { MigrationInterface, QueryRunner } from 'typeorm';

/** Profiles a member marked "Not interested" in Discover. */
export class CreateDiscoveryDismissals1800000039000 implements MigrationInterface {
  name = 'CreateDiscoveryDismissals1800000039000';
  async up(queryRunner: QueryRunner): Promise<void> {
    if (await queryRunner.hasTable('discovery_dismissals')) return;
    await queryRunner.query(`CREATE TABLE \`discovery_dismissals\` (
      \`userId\` char(36) NOT NULL,
      \`targetId\` char(36) NOT NULL,
      \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      INDEX \`IDX_discovery_dismissals_target\` (\`targetId\`),
      PRIMARY KEY (\`userId\`, \`targetId\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS `discovery_dismissals`');
  }
}

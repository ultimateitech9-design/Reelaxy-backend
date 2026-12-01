import { MigrationInterface, QueryRunner } from 'typeorm';

/** Browser Web Push subscriptions for incoming-call alerts. */
export class CreateWebPushSubscriptions1800000032000 implements MigrationInterface {
  name = 'CreateWebPushSubscriptions1800000032000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE \`web_push_subscriptions\` (
      \`id\` varchar(36) NOT NULL,
      \`userId\` char(36) NOT NULL,
      \`endpoint\` varchar(700) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      \`p256dh\` varchar(200) NOT NULL,
      \`auth\` varchar(100) NOT NULL,
      \`userAgent\` varchar(200) NULL,
      \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      \`updatedAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
      PRIMARY KEY (\`id\`),
      UNIQUE INDEX \`UQ_web_push_subscriptions_endpoint\` (\`endpoint\`),
      INDEX \`IDX_web_push_subscriptions_user\` (\`userId\`)
    ) ENGINE=InnoDB`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE `web_push_subscriptions`');
  }
}

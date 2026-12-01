import { MigrationInterface, QueryRunner } from 'typeorm';

/** Guests count as men on Reelaxy: give existing guests without a gender "male". */
export class GuestsDefaultMale1800000035000 implements MigrationInterface {
  name = 'GuestsDefaultMale1800000035000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("UPDATE `users` SET `gender` = 'male' WHERE `isGuest` = 1 AND (`gender` IS NULL OR TRIM(`gender`) = '')");
  }

  public async down(): Promise<void> {
    // Not reversible: guests created later also default to male.
  }
}

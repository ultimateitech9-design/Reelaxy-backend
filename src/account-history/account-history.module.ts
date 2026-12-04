import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RolesGuard } from '../auth/roles.guard';
import { User } from '../users/user.entity';
import { AccountHistory } from './account-history.entity';
import { AccountHistoryController } from './account-history.controller';
import { AccountHistoryService } from './account-history.service';

@Global()
@Module({
  imports: [TypeOrmModule.forFeature([AccountHistory, User])],
  controllers: [AccountHistoryController],
  providers: [AccountHistoryService, RolesGuard],
  exports: [AccountHistoryService],
})
export class AccountHistoryModule {}

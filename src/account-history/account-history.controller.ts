import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Roles, RolesGuard } from '../auth/roles.guard';
import { AccountHistoryService } from './account-history.service';

/** Super admin: who edited or deleted which member account. */
@Controller('api/account-history')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles('super_admin')
export class AccountHistoryController {
  constructor(private readonly history: AccountHistoryService) {}

  @Get()
  list(@Query('page') page?: string, @Query('action') action?: string, @Query('actor') actor?: string, @Query('search') search?: string) {
    return this.history.list({ page: Number(page) || 1, action, actor, search });
  }
}

import { Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { PayoutInput, PayoutsService, WithdrawalRequest } from '../payouts/payouts.service';
import { CoordinatorGuard } from './coordinator.guard';
import { CoordinatorBulkUsersDto, CoordinatorEmailDto, CoordinatorLoginDto, CoordinatorPhotoDto, CoordinatorRegisterDto, CoordinatorResetDto, CoordinatorUsersQueryDto } from './coordinators.dto';
import { CoordinatorsService } from './coordinators.service';
import { AccountHistoryService, coordinatorActor } from '../account-history/account-history.service';
import type { AccountHistoryAction } from '../account-history/account-history.entity';

@Controller('coordinators')
export class CoordinatorsController {
  constructor(private readonly service: CoordinatorsService, private readonly payouts: PayoutsService, private readonly history: AccountHistoryService) {}

  /** Runs a coordinator action on a member, then records it in account history. */
  private async logged<T>(req: any, userId: string, action: AccountHistoryAction, details: string, result: Promise<T>) {
    const value = await result;
    void this.history.record({ id: userId }, action, coordinatorActor(req), { details, ...(action === 'photos' ? { fields: ['photos'] } : {}) });
    return value;
  }
  @Post('auth/signup-otp') requestSignup(@Body() body: CoordinatorEmailDto, @Req() req: any) { this.service.throttle(`email:${req.ip}`, 15); return this.service.sendCode(body.email, 'signup'); }
  @Post('auth/register') register(@Body() body: CoordinatorRegisterDto, @Req() req: any) { this.service.throttle(`verify:${req.ip}`, 20); return this.service.register(body); }
  @Post('auth/login') @HttpCode(200) login(@Body() body: CoordinatorLoginDto, @Req() req: any) { this.service.throttle(`login:${req.ip}:${body.email}`, 10); return this.service.login(body); }
  @Post('auth/forgot-password') requestReset(@Body() body: CoordinatorEmailDto, @Req() req: any) { this.service.throttle(`email:${req.ip}`, 15); return this.service.sendCode(body.email, 'reset'); }
  @Post('auth/reset-password') reset(@Body() body: CoordinatorResetDto, @Req() req: any) { this.service.throttle(`verify:${req.ip}`, 20); return this.service.reset(body); }
  @Get('me') @UseGuards(CoordinatorGuard) me(@Req() req: any) { return { coordinator: this.service.publicCoordinator(req.coordinator) }; }
  @Post('auth/logout') @UseGuards(CoordinatorGuard) logout(@Req() req: any) { return this.service.logout(req.coordinator.id); }
  @Get('earnings') @UseGuards(CoordinatorGuard) earnings(@Req() req: any) { return this.service.earnings(req.coordinator.id); }
  @Get('earnings/report') @UseGuards(CoordinatorGuard) earningsReport(@Req() req: any, @Query('from') from?: string, @Query('to') to?: string) { return this.service.earningsReport(req.coordinator.id, from, to); }
  @Get('payout-accounts') @UseGuards(CoordinatorGuard) payoutAccounts(@Req() req: any) { return this.payouts.listAccounts('coordinator', req.coordinator.id); }
  @Post('payout-accounts') @UseGuards(CoordinatorGuard) createPayoutAccount(@Req() req: any, @Body() body: PayoutInput) { return this.payouts.createAccount('coordinator', req.coordinator.id, body); }
  @Patch('payout-accounts/:id') @UseGuards(CoordinatorGuard) updatePayoutAccount(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() body: PayoutInput) { return this.payouts.updateAccount('coordinator', req.coordinator.id, id, body); }
  @Delete('payout-accounts/:id') @UseGuards(CoordinatorGuard) deletePayoutAccount(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) { return this.payouts.deleteAccount('coordinator', req.coordinator.id, id); }
  @Get('withdrawals') @UseGuards(CoordinatorGuard) withdrawals(@Req() req: any) { return this.payouts.withdrawals('coordinator', req.coordinator.id); }
  @Post('withdrawals/:id/cancel') @UseGuards(CoordinatorGuard) cancelWithdrawal(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) { return this.payouts.cancelWithdrawal('coordinator', req.coordinator.id, id); }
  @Post('withdrawals') @UseGuards(CoordinatorGuard) withdraw(@Req() req: any, @Body() body: WithdrawalRequest) { this.service.throttle(`withdraw:${req.coordinator.id}`, 10); return this.payouts.requestWithdrawal('coordinator', req.coordinator.id, body); }
  @Get('users') @UseGuards(CoordinatorGuard) users(@Req() req: any, @Query() query: CoordinatorUsersQueryDto) { return this.service.listUsers(req.coordinator.id, query); }
  @Get('users/export') @UseGuards(CoordinatorGuard) exportUsers(@Req() req: any, @Query('cursor') cursor?: string) { return this.service.exportUsers(req.coordinator.id, cursor); }
  @Get('users/:id') @UseGuards(CoordinatorGuard) user(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) { return this.service.userDetails(req.coordinator.id, id); }
  @Get('users/:id/activity') @UseGuards(CoordinatorGuard) activity(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Query('page') page?: string) { return this.service.userActivity(req.coordinator.id, id, Number(page || 1)); }
  @Get('users/:id/revenue') @UseGuards(CoordinatorGuard) userRevenue(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Query('page') page?: string) { return this.service.userRevenue(req.coordinator.id, id, Number(page || 1)); }
  @Post('users/:id/unlink') @UseGuards(CoordinatorGuard) unlink(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) { return this.logged(req, id, 'unlinked', 'Unlinked from coordinator', this.service.unlinkUser(req.coordinator.id, id)); }
  @Post('users/:id/ban') @UseGuards(CoordinatorGuard) ban(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) { return this.logged(req, id, 'status', 'Banned by coordinator', this.service.moderateUser(req.coordinator.id, id, 'ban')); }
  // Coordinators cannot delete user accounts (only super admin can).
  @Post('users/:id/photo') @UseGuards(CoordinatorGuard) updatePhoto(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() body: CoordinatorPhotoDto) { this.service.throttle(`photo:${req.coordinator.id}`, 30); return this.logged(req, id, 'photos', 'Main photo updated', this.service.updatePhoto(req.coordinator.id, id, body.photo)); }
  @Post('users/:id/photos') @UseGuards(CoordinatorGuard) addPhoto(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() body: CoordinatorPhotoDto) { this.service.throttle(`photo:${req.coordinator.id}`, 30); return this.logged(req, id, 'photos', 'Photo added', this.service.editPhotos(req.coordinator.id, id, 'add', -1, body.photo)); }
  @Post('users/:id/photos/:index/replace') @UseGuards(CoordinatorGuard) replacePhoto(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Param('index', ParseIntPipe) index: number, @Body() body: CoordinatorPhotoDto) { this.service.throttle(`photo:${req.coordinator.id}`, 30); return this.logged(req, id, 'photos', `Photo ${index + 1} replaced`, this.service.editPhotos(req.coordinator.id, id, 'replace', index, body.photo)); }
  @Post('users/:id/photos/:index/delete') @UseGuards(CoordinatorGuard) deletePhoto(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Param('index', ParseIntPipe) index: number) { return this.logged(req, id, 'photos', `Photo ${index + 1} deleted`, this.service.editPhotos(req.coordinator.id, id, 'delete', index)); }
  @Post('users/:id/photos/:index/main') @UseGuards(CoordinatorGuard) mainPhoto(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Param('index', ParseIntPipe) index: number) { return this.logged(req, id, 'photos', `Photo ${index + 1} set as main`, this.service.editPhotos(req.coordinator.id, id, 'main', index)); }
  @Post('users/bulk') @UseGuards(CoordinatorGuard) createUsers(@Req() req: any, @Body() body: CoordinatorBulkUsersDto) { this.service.throttle(`create:${req.coordinator.id}`, 15); return this.service.createUsers(req.coordinator.id, body); }
}

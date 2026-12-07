import { Controller, Get, Post, Patch, Delete, Param, Body, Query, UseGuards, Request } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { UsersService } from './users.service';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { Roles, RolesGuard } from '../auth/roles.guard';
import { EmailManagementService } from './email-management.service';
import { EmailDto, EmailOtpDto, GuestUpgradeDto, OtpDto } from './dto/email-management.dto';
import { AccountHistoryService, actorFrom } from '../account-history/account-history.service';

@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService, private readonly emailManagement: EmailManagementService, private readonly history: AccountHistoryService) {}

  /** Records a primary-email change made by the member. */
  private async emailChanged<T>(req: any, result: Promise<T>) {
    const value = await result;
    void this.history.record({ id: req.user.userId }, 'email', actorFrom(req), { details: 'Changed primary email' });
    return value;
  }

  @UseGuards(AuthGuard('jwt')) @Post('me/upgrade/request-otp') requestGuestUpgrade(@Request() req: any, @Body() body: EmailDto) { return this.emailManagement.requestGuestUpgrade(req.user.userId, body.email); }
  @UseGuards(AuthGuard('jwt')) @Post('me/upgrade/verify') async verifyGuestUpgrade(@Request() req: any, @Body() body: GuestUpgradeDto) { const result = await this.emailManagement.verifyGuestUpgrade(req.user.userId, body.otp, body.password, body.name, body.gender); void this.history.record({ id: req.user.userId }, 'made_permanent', actorFrom(req), { details: `Guest made permanent${body.gender ? ` · gender set to ${body.gender}` : ''}` }); return result; }
  @UseGuards(AuthGuard('jwt')) @Get('me/emails') listEmails(@Request() req: any) { return this.emailManagement.list(req.user.userId); }
  @UseGuards(AuthGuard('jwt')) @Post('me/emails/change/request-old-otp') requestOldEmailOtp(@Request() req: any) { return this.emailManagement.requestOldPrimary(req.user.userId); }
  @UseGuards(AuthGuard('jwt')) @Post('me/emails/change/verify-old-otp') verifyOldEmailOtp(@Request() req: any, @Body() body: OtpDto) { return this.emailManagement.verifyOldPrimary(req.user.userId, body.otp); }
  @UseGuards(AuthGuard('jwt')) @Post('me/emails/change/request-new-otp') requestNewEmailOtp(@Request() req: any, @Body() body: EmailDto) { return this.emailManagement.requestNewPrimary(req.user.userId, body.email); }
  @UseGuards(AuthGuard('jwt')) @Post('me/emails/change/verify-new-otp') verifyNewEmailOtp(@Request() req: any, @Body() body: OtpDto) { return this.emailChanged(req, this.emailManagement.verifyNewPrimary(req.user.userId, body.otp)); }
  @UseGuards(AuthGuard('jwt')) @Post('me/emails/secondary/request-otp') requestSecondaryOtp(@Request() req: any, @Body() body: EmailDto) { return this.emailManagement.requestSecondary(req.user.userId, body.email); }
  @UseGuards(AuthGuard('jwt')) @Post('me/emails/secondary/verify-otp') verifySecondaryOtp(@Request() req: any, @Body() body: OtpDto) { return this.emailManagement.verifySecondary(req.user.userId, body.otp); }
  @UseGuards(AuthGuard('jwt')) @Post('me/emails/secondary/remove/request-otp') requestRemoveSecondaryOtp(@Request() req: any, @Body() body: EmailDto) { return this.emailManagement.requestRemoveSecondary(req.user.userId, body.email); }
  @UseGuards(AuthGuard('jwt')) @Post('me/emails/secondary/remove') removeSecondary(@Request() req: any, @Body() body: EmailOtpDto) { return this.emailManagement.removeSecondary(req.user.userId, body.email, body.otp); }
  @UseGuards(AuthGuard('jwt')) @Post('me/emails/secondary/make-primary') makePrimary(@Request() req: any, @Body() body: EmailDto) { return this.emailChanged(req, this.emailManagement.makePrimary(req.user.userId, body.email)); }
  @UseGuards(AuthGuard('jwt')) @Post('me/emails/recovery/request-otp') requestRecoveryOtp(@Request() req: any) { return this.emailManagement.requestRecovery(req.user.userId); }
  @UseGuards(AuthGuard('jwt')) @Post('me/emails/recovery/verify-otp') verifyRecoveryOtp(@Request() req: any, @Body() body: OtpDto) { return this.emailManagement.verifyRecovery(req.user.userId, body.otp); }

  /** GET /users/me — returns the currently authenticated user's profile */
  @UseGuards(AuthGuard('jwt'))
  @Get('me')
  getMe(@Request() req: any) {
    return this.usersService.findById(req.user.userId);
  }

  /** Persist the member's Clear All acknowledgement across sessions. */
  @UseGuards(AuthGuard('jwt'))
  @Post('me/notifications/clear-all')
  clearAllNotifications(@Request() req: any) {
    return this.usersService.clearAllNotifications(req.user.userId);
  }

  /** GET /users/me/insights — real profile activity for the signed-in user */
  @UseGuards(AuthGuard('jwt'))
  @Get('me/insights')
  getMyInsights(@Request() req: any) {
    return this.usersService.getProfileInsights(req.user.userId);
  }

  @UseGuards(AuthGuard('jwt'))
  @Get('me/profile-visitors')
  profileVisitors(@Request() req: any, @Query('offset') offset?: string) {
    return this.usersService.profileVisitors(req.user.userId, Number(offset) || 0);
  }

  @UseGuards(AuthGuard('jwt'))
  @Get('me/profile-visitors/:id/details')
  profileVisitorDetails(@Request() req: any, @Param('id') id: string) {
    return this.usersService.profileVisitorDetails(req.user.userId, id);
  }

  /** PATCH /users/me — update the currently authenticated user's profile */
  @UseGuards(AuthGuard('jwt'))
  @Patch('me')
  updateMe(@Request() req: any, @Body() dto: UpdateProfileDto) {
    return this.usersService.update(req.user.userId, dto, actorFrom(req));
  }

  @UseGuards(AuthGuard('jwt'))
  @Post('me/coins/recharge')
  rechargeCoins(@Request() req: any, @Body('amount') amount: number) {
    return this.usersService.rechargeCoins(req.user.userId, amount);
  }

  @UseGuards(AuthGuard('jwt'))
  @Post('me/coins/spend')
  spendCoins(@Request() req: any, @Body('amount') amount: number) {
    return this.usersService.spendCoins(req.user.userId, amount);
  }

  @UseGuards(AuthGuard('jwt'))
  @Post('me/coins/gift')
  sendGift(@Request() req: any, @Body() body: { receiverId?: string; amount?: number; label?: string }) {
    return this.usersService.sendGift(req.user.userId, String(body.receiverId || ''), Number(body.amount), body.label);
  }

  @UseGuards(AuthGuard('jwt'))
  @Post('me/coins/withdraw')
  requestWithdrawal(@Request() req: any, @Body() body: { amount?: number; payoutAccount?: string }) {
    return this.usersService.requestWithdrawal(req.user.userId, Number(body.amount), String(body.payoutAccount || ''));
  }

  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('admin', 'super_admin')
  @Get('admin/coin-transactions')
  getCoinTransactions() {
    return this.usersService.getCoinTransactions();
  }

  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('admin', 'super_admin')
  @Get('admin/users/:id/coin-transactions')
  getUserCoinTransactions(@Param('id') id: string) {
    return this.usersService.getUserCoinTransactions(id);
  }

  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('admin', 'super_admin')
  @Post('admin/coins/credit')
  creditGiftCoins(
    @Request() req: any,
    @Body() body: { userId?: string; amount?: number; note?: string },
  ) {
    return this.usersService.creditGiftCoins(
      String(body.userId || ''),
      Number(body.amount),
      String(body.note || ''),
      String(req.user.userId || ''),
    );
  }

  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('admin', 'super_admin')
  @Patch('admin/coin-transactions/:id/withdrawal')
  updateWithdrawalStatus(@Param('id') id: string, @Body('status') status: 'completed' | 'rejected') {
    return this.usersService.updateWithdrawalStatus(id, status);
  }

  /** GET /users/me/export - returns a portable copy of the authenticated user's data */
  @UseGuards(AuthGuard('jwt'))
  @Get('me/export')
  exportMe(@Request() req: any) {
    return this.usersService.exportMe(req.user.userId);
  }

  /** PATCH /users/me/deactivate - pauses the account and removes it from discovery */
  @UseGuards(AuthGuard('jwt'))
  @Patch('me/deactivate')
  deactivateMe(@Request() req: any) {
    return this.usersService.deactivateMe(req.user.userId, actorFrom(req));
  }

  /** DELETE /users/me — permanently delete the currently authenticated user's account and all associated data */
  @UseGuards(AuthGuard('jwt'))
  @Delete('me')
  async deleteMe(@Request() req: any) {
    return this.usersService.removeMe(req.user.userId, actorFrom(req));
  }

  /** POST /users/:id/view — records a real Discover profile impression. */
  @UseGuards(AuthGuard('jwt'))
  @Post(':id/view')
  recordProfileView(@Param('id') id: string, @Request() req: any) {
    return this.usersService.recordProfileView(id, req.user.userId);
  }

  @UseGuards(AuthGuard('jwt'))
  @Post(':id/detail-view')
  recordProfileDetailView(@Param('id') id: string, @Request() req: any) {
    return this.usersService.recordProfileView(id, req.user.userId, true);
  }

  @UseGuards(AuthGuard('jwt'))
  @Get(':id/details')
  async getProfileDetails(@Param('id') id: string, @Request() req: any) {
    return this.usersService.findProfileDetails(id, req.user.userId);
  }

  @UseGuards(AuthGuard('jwt'))
  @Get(':id')
  async getUser(@Param('id') id: string, @Request() req: any) {
    // Full record (email, phone, location, balances) only for the owner or staff;
    // other members get the public profile.
    const staff = ['admin', 'super_admin', 'support', 'sales'].includes(String(req.user?.role));
    if (staff || id === req.user?.userId) return this.usersService.findById(id);
    return this.usersService.findProfileDetails(id, req.user.userId);
  }

  // Editing or deleting someone else's account is staff-only (members use /users/me).
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('admin', 'super_admin')
  @Patch(':id')
  update(@Param('id') id: string, @Body() body: UpdateProfileDto, @Request() req: any) {
    return this.usersService.update(id, body, actorFrom(req));
  }

  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('admin', 'super_admin')
  @Delete(':id')
  remove(@Param('id') id: string, @Request() req: any) {
    return this.usersService.remove(id, actorFrom(req));
  }
}

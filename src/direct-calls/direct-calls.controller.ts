import { parseBlockScope } from '../matches/block-scope';
import { Body, Controller, Get, Patch, Post, Request, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Roles, RolesGuard } from '../auth/roles.guard';
import { DirectCallSettings, DirectCallsService } from './direct-calls.service';

@UseGuards(AuthGuard('jwt'))
@Controller('direct-calls')
export class DirectCallsController {
  constructor(private readonly directCalls: DirectCallsService) {}

  /** Rates, coin packs, free calls left this month and the caller's balance. */
  @Get('summary')
  summary(@Request() req: any) {
    return this.directCalls.summary(req.user.userId);
  }

  /** The signed-in member's share of call minutes and gifts (Benefits page). */
  @Get('earning-terms')
  earningTerms(@Request() req: any) {
    return this.directCalls.earningTerms(req.user.userId);
  }

  /** Enable or disable all new incoming audio and video calls. */
  @Patch('preferences')
  preferences(@Request() req: any, @Body('allowDirectCalls') allowDirectCalls: boolean) {
    return this.directCalls.setAllowDirectCalls(req.user.userId, allowDirectCalls);
  }

  /** Block someone from the call screen (works without a match). */
  @Post('block')
  block(@Request() req: any, @Body('userId') userId: string, @Body('scope') scope?: string) {
    return this.directCalls.blockUser(req.user.userId, userId, parseBlockScope(scope));
  }

  /** Report someone from their profile; goes to super-admin complaints. */
  @Post('report-user')
  reportUser(@Request() req: any, @Body() body: { userId: string; reason: string; details?: string }) {
    return this.directCalls.reportUser(req.user.userId, String(body.userId || ''), body.reason, body.details || '');
  }

  /** Report someone from the call screen; goes to super-admin complaints. */
  @Post('report')
  report(@Request() req: any, @Body() body: { callId: string; reason: string; details?: string }) {
    return this.directCalls.reportCall(req.user.userId, body.callId, body.reason, body.details || '');
  }

  @Get('admin/settings')
  @UseGuards(RolesGuard)
  @Roles('admin', 'super_admin')
  adminSettings() {
    return this.directCalls.settings();
  }

  @Get('admin/stats')
  @UseGuards(RolesGuard)
  @Roles('admin', 'super_admin')
  adminStats() {
    return this.directCalls.adminStats();
  }

  @Patch('admin/settings')
  @UseGuards(RolesGuard)
  @Roles('super_admin')
  updateAdminSettings(@Body() body: Partial<DirectCallSettings>) {
    return this.directCalls.updateSettings(body);
  }
}

import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { Roles, RolesGuard } from '../auth/roles.guard';
import { clientIp } from '../common/client-ip';
import { IpBlockService } from './ip-block.service';

class BlockIpDto {
  @IsString() @MaxLength(64) ip: string;
  @IsOptional() @IsString() @MaxLength(255) reason?: string;
}

/** Super admin: list, block and unblock IP addresses. */
@Controller('api/blocked-ips')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles('super_admin')
export class IpBlockController {
  constructor(private readonly ipBlocks: IpBlockService) {}

  @Get()
  list() { return this.ipBlocks.list(); }

  @Post()
  block(@Body() body: BlockIpDto, @Req() request: any) {
    const actor = request.user?.email || request.user?.userId || 'super admin';
    return this.ipBlocks.block(body.ip, body.reason, String(actor), clientIp(request));
  }

  @Delete(':id')
  unblock(@Param('id', ParseUUIDPipe) id: string) { return this.ipBlocks.unblock(id); }
}

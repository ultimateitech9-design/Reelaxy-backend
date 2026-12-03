import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RolesGuard } from '../auth/roles.guard';
import { User } from '../users/user.entity';
import { BlockedIp } from './blocked-ip.entity';
import { IpBlockController } from './ip-block.controller';
import { IpBlockService } from './ip-block.service';

@Global()
@Module({
  imports: [TypeOrmModule.forFeature([BlockedIp, User])],
  controllers: [IpBlockController],
  providers: [IpBlockService, RolesGuard],
  exports: [IpBlockService],
})
export class SecurityModule {}

import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/user.entity';
import { PushNotificationsController } from './push-notifications.controller';
import { PushNotificationsService } from './push-notifications.service';
import { UserDevice } from './user-device.entity';
import { WebPushSubscription } from './web-push-subscription.entity';
import { WebPushService } from './web-push.service';

@Module({
  imports: [TypeOrmModule.forFeature([UserDevice, User, WebPushSubscription])],
  controllers: [PushNotificationsController],
  providers: [PushNotificationsService, WebPushService],
  exports: [PushNotificationsService, WebPushService],
})
export class PushNotificationsModule {}

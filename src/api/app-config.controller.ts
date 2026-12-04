import { Controller, Get } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformSetting } from '../platform/platform-setting.entity';

/** Public, read-only switches the apps need (no secrets). Super admin edits them in Settings. */
@Controller('app-config')
export class AppConfigController {
  constructor(@InjectRepository(PlatformSetting) private readonly settingRepo: Repository<PlatformSetting>) {}

  @Get()
  async config() {
    const setting = await this.settingRepo.findOne({ where: { key: 'platform_flags' } });
    const value = (setting?.value || {}) as Record<string, boolean>;
    return { chatEmoji: value.chatEmoji ?? true, heroVideo: value.heroVideo ?? true };
  }
}

import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export class GuestLoginDto {
  @IsIn(['male'], { message: 'Choose Male for guest login. Female users must create a permanent account.' })
  gender: 'male';

  @IsOptional()
  @IsString()
  @MaxLength(16)
  referralCode?: string;
}

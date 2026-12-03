import {
  Controller,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  Req,
  Res,
  Headers,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Request, Response } from 'express';
import { AuthService } from './auth.service';
import { TokenBlacklistService } from './token-blacklist.service';
import { LoginDto } from './dto/login.dto';
import { GoogleAuthDto } from './dto/google-auth.dto';
import { RequestRegistrationOtpDto } from './dto/request-registration-otp.dto';
import { VerifyRegistrationDto } from './dto/verify-registration.dto';
import { GuestLoginDto } from './dto/guest-login.dto';
import { clientIp } from '../common/client-ip';
import { IpBlockService } from '../security/ip-block.service';
import { RequestPasswordResetDto } from './dto/request-password-reset.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly blacklist: TokenBlacklistService,
    private readonly ipBlocks: IpBlockService,
  ) {}

  private loginContext(request: Request) {
    const ipAddress = clientIp(request as any);
    return {
      ipAddress: ipAddress === 'unknown' ? 'Unknown' : ipAddress,
      device: String(request.headers['x-client-user-agent'] || request.headers['user-agent'] || 'Unknown device'),
    };
  }

  private tokenFrom(authHeader: string | undefined, body?: { token?: string }) {
    if (authHeader?.startsWith('Bearer ')) return authHeader.slice(7).trim();
    return body?.token;
  }

  @Post('register/request-otp')
  @HttpCode(HttpStatus.OK)
  async requestRegistrationOtp(@Body() dto: RequestRegistrationOtpDto, @Req() request: Request) {
    await this.ipBlocks.assertAllowed(clientIp(request as any));
    return this.authService.requestRegistrationOtp(dto.email);
  }

  @Post('forgot-password/request-otp')
  @HttpCode(HttpStatus.OK)
  requestPasswordResetOtp(@Body() dto: RequestPasswordResetDto) {
    return this.authService.requestPasswordResetOtp(dto.email);
  }

  @Post('forgot-password/reset')
  @HttpCode(HttpStatus.OK)
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto.email, dto.otp, dto.newPassword);
  }

  @Post('register')
  async register(@Body() dto: VerifyRegistrationDto, @Req() request: Request) {
    const context = this.loginContext(request);
    await this.ipBlocks.assertAllowed(context.ipAddress);
    return this.authService.register(dto, context);
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body() dto: LoginDto, @Req() request: Request) {
    return this.authService.login(dto, this.loginContext(request));
  }

  /** Fast login: creates a guest account and signs it in, no form needed. */
  @Post('guest')
  @HttpCode(HttpStatus.OK)
  guestLogin(@Req() request: Request, @Body() body: GuestLoginDto) {
    return this.authService.guestLogin(this.loginContext(request), typeof body?.referralCode === 'string' ? body.referralCode.slice(0, 16) : undefined);
  }

  @Post('google')
  @HttpCode(HttpStatus.OK)
  googleLogin(@Body() dto: GoogleAuthDto, @Req() request: Request) {
    return this.authService.googleLogin(dto.credential, this.loginContext(request), dto.referralCode);
  }

  @Post('admin/login')
  @HttpCode(HttpStatus.OK)
  async adminLogin(
    @Body() dto: LoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.authService.adminLogin(dto, this.loginContext(request));
    
    // Set the token as an HTTP-only cookie
    response.cookie('admin_token', result.access_token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: 1000 * 60 * 60 * 24, // 1 day
    });

    return { message: 'Admin login successful', user: result.user };
  }

  @Post('super-admin/login')
  @HttpCode(HttpStatus.OK)
  async superAdminLogin(
    @Body() dto: LoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.authService.superAdminLogin(dto, this.loginContext(request));
    
    response.cookie('admin_token', result.access_token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: 1000 * 60 * 60 * 24, // 1 day
    });

    return { message: 'Super Admin login successful', user: result.user };
  }

  @Post('management/login')
  @HttpCode(HttpStatus.OK)
  async managementLogin(
    @Body() dto: LoginDto & { role: string },
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.authService.managementLogin(dto, this.loginContext(request));

    response.cookie('management_token', result.access_token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: 1000 * 60 * 60 * 24,
    });

    return { message: 'Management login successful', user: result.user, access_token: result.access_token };
  }

  /**
   * POST /auth/logout
   *
   * Accepts the JWT via:
   *   1. Authorization: Bearer <token>  header  (from the logout() utility)
   *   2. Body: { token }                         (from navigator.sendBeacon on browser close)
   *
   * The token is added to the in-memory blacklist, which is checked by JwtStrategy
   * on every subsequent request.
   */
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: { token?: string },
  ) {
    const token = this.tokenFrom(authHeader, body);

    if (token) {
      await this.authService.endSession(token);
      await this.authService.endGuestAccount(token);
      this.blacklist.blacklist(token);
    }

    return { message: 'Logged out successfully' };
  }

  /** Renews a member session while the app is in use (sliding expiry). */
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  refresh(@Headers('authorization') authHeader: string | undefined) {
    return this.authService.refreshUserToken(this.tokenFrom(authHeader));
  }

  @Post('activity')
  @HttpCode(HttpStatus.OK)
  activity(@Headers('authorization') authHeader: string | undefined) {
    return this.authService.touchSession(this.tokenFrom(authHeader));
  }
}

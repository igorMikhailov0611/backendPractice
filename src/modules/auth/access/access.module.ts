import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';

import { RbacModule } from '@/modules/rbac/rbac.module';
import { User } from '@/modules/users/entities/user.entity';

import { AuthCookies } from '../auth-cookies.service';
import { TokenService } from '../token.service';
import { ProtectedChain } from './protected-chain.service';
import { UserStatusReader } from './user-status-reader';

/**
 * The protected chain as a module of its own (deletion plan B4). Split out of AuthModule because two
 * sides need it: AuthModule (the global guards) and UsersModule (deletion-confirm runs the chain in
 * its handler). AuthModule already imports UsersModule, so UsersModule importing AuthModule back
 * would be a cycle; both import this leaf module instead.
 *
 * TokenService moved here with it: the chain verifies access tokens, and AuthModule still signs
 * them through the same exported instance. AuthCookies too: deletion-confirm clears the cookies.
 */
@Module({
  imports: [
    // No module-wide defaults: every sign/verify passes its own secret, so the
    // access key can never be used for a refresh token by accident.
    JwtModule.register({}),
    TypeOrmModule.forFeature([User]),
    RbacModule,
  ],
  providers: [TokenService, UserStatusReader, ProtectedChain, AuthCookies],
  exports: [TokenService, UserStatusReader, ProtectedChain, AuthCookies],
})
export class AccessModule {}

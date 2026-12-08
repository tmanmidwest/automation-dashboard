import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { OAuthClientService } from './oauth-client.service';
import { OAuthFlowService } from './oauth-flow.service';
import { OAuthAdminController } from './oauth-admin.controller';
import { OAuthMetadataController } from './oauth-metadata.controller';
import { OAuthAuthorizeController } from './oauth-authorize.controller';
import { OAuthConsentController } from './oauth-consent.controller';
import { OAuthTokenController } from './oauth-token.controller';
import { OAuthGrantsController } from './oauth-grants.controller';
import { OAuthRegisterController } from './oauth-register.controller';
import { ClientRegistrationService } from './client-registration.service';
import { GatewayModule } from '../gateway/gateway.module';

@Module({
  // AuthModule exports OAuthTokenService (JWT) + AuthService (session → SessionUser).
  // GatewayModule: the consent screen names the endpoint and the tools the caller will get.
  imports: [AuthModule, GatewayModule],
  controllers: [
    OAuthAdminController,
    OAuthMetadataController,
    OAuthAuthorizeController,
    OAuthConsentController,
    OAuthTokenController,
    OAuthGrantsController,
    OAuthRegisterController,
  ],
  providers: [OAuthClientService, OAuthFlowService, ClientRegistrationService],
  exports: [OAuthClientService],
})
export class OAuthModule {}

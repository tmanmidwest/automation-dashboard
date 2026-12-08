import { Body, Controller, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../auth/decorators';
import { AuditService } from '../logging/audit.service';
import { ClientRegistrationService, RegistrationError, type DcrRequest } from './client-registration.service';

/**
 * RFC 7591 Dynamic Client Registration, for MCP clients that don't use Client ID Metadata
 * Documents. Public by necessity; the client it creates is pending until an admin approves it,
 * so registering grants nothing on its own. Rate-limited per source address.
 */
@Public()
@Controller('oauth')
export class OAuthRegisterController {
  constructor(
    private readonly registration: ClientRegistrationService,
    private readonly audit: AuditService,
  ) {}

  @Post('register')
  @HttpCode(201)
  async register(@Body() body: DcrRequest, @Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      const out = await this.registration.register(body ?? {}, req.ip);
      await this.audit
        .record({ action: 'oauth.client_registered', target: String(out.client_id), meta: { name: out.client_name, source: 'dcr', ip: req.ip ?? null } })
        .catch(() => undefined);
      res.status(201).json(out);
    } catch (err) {
      if (err instanceof RegistrationError) {
        res.status(err.status).json({ error: err.code, error_description: err.description });
        return;
      }
      throw err;
    }
  }
}

import { Injectable } from '@nestjs/common';
import type { NotificationChannelId, NotificationMessage } from '@cerebro/shared';
import { MailService } from '../../mail/mail.service';
import { NotificationChannel } from './notification-channel';
import { renderAlert } from '../email-templates';

/** Email channel — reuses the existing SMTP MailService. */
@Injectable()
export class EmailChannel implements NotificationChannel {
  readonly id: NotificationChannelId = 'email';

  constructor(private readonly mail: MailService) {}

  async send(msg: NotificationMessage, recipients: string[]): Promise<void> {
    const sev = msg.severity ?? 'info';
    const html = renderAlert({
      title: msg.title,
      body: msg.body,
      severity: sev,
      source: msg.source,
      link: msg.link ?? null,
      facts: msg.facts,
      chips: msg.chips,
    });
    const link = msg.link && process.env.APP_URL ? `\n\n${msg.link.label}: ${process.env.APP_URL.replace(/\/$/, '')}${msg.link.path}` : '';
    const facts = (msg.facts ?? []).map((f) => `${f.label}: ${f.value}`).join('\n');
    const chips = msg.chips?.length ? `\n${msg.chips.join(', ')}` : '';
    await this.mail.send(recipients.join(', '), `[Cerebro · ${sev}] ${msg.title}`, html, `${msg.title}\n\n${msg.body}${facts ? `\n\n${facts}` : ''}${chips}${link}`);
  }

  /** A pre-rendered email (the morning digest). */
  async sendRendered(recipients: string[], subject: string, html: string, text: string): Promise<void> {
    await this.mail.send(recipients.join(', '), subject, html, text);
  }
}

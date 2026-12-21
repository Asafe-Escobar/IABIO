/**
 * Pluggable e-mail: Resend (HTTP API, default), SMTP (nodemailer) or `log` in development
 * (records that a mail went out, never its body: links carry single-use tokens).
 * Tests inject a fake that keeps the messages.
 */
import nodemailer from 'nodemailer';
import type { Config } from '../config.js';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface Mailer {
  send(msg: MailMessage): Promise<void>;
}

export class MailError extends Error {}

export function resendMailer(opts: { apiKey: string; from: string; baseUrl?: string }): Mailer {
  return {
    async send(msg) {
      let res: Response;
      try {
        res = await fetch(`${opts.baseUrl ?? 'https://api.resend.com'}/emails`, {
          method: 'POST',
          headers: { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ from: opts.from, to: [msg.to], subject: msg.subject, text: msg.text, ...(msg.html ? { html: msg.html } : {}) }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        throw new MailError('resend: connection failed');
      }
      if (!res.ok) throw new MailError(`resend: HTTP ${res.status}`);
    },
  };
}

export function smtpMailer(opts: { url: string; from: string }): Mailer {
  const transport = nodemailer.createTransport(opts.url);
  return {
    async send(msg) {
      try {
        await transport.sendMail({ from: opts.from, to: msg.to, subject: msg.subject, text: msg.text, ...(msg.html ? { html: msg.html } : {}) });
      } catch {
        throw new MailError('smtp: send failed');
      }
    },
  };
}

export function logMailer(log: { info: (obj: object, msg: string) => void }): Mailer {
  return {
    async send(msg) {
      log.info({ subject: msg.subject }, 'mail (MAIL_PROVIDER=log): not sent');
    },
  };
}

/** Test double: keeps every message (to read the link from it). */
export function createFakeMailer() {
  const sent: MailMessage[] = [];
  let fail = false;
  const mailer: Mailer & { sent: MailMessage[]; failNext(): void } = {
    sent,
    failNext() {
      fail = true;
    },
    async send(msg) {
      if (fail) {
        fail = false;
        throw new MailError('fake: failure');
      }
      sent.push(msg);
    },
  };
  return mailer;
}

export function mailerFromConfig(config: Config, log: { info: (obj: object, msg: string) => void }): Mailer {
  if (config.MAIL_PROVIDER === 'resend' && config.RESEND_API_KEY) return resendMailer({ apiKey: config.RESEND_API_KEY, from: config.MAIL_FROM });
  if (config.MAIL_PROVIDER === 'smtp' && config.SMTP_URL) return smtpMailer({ url: config.SMTP_URL, from: config.MAIL_FROM });
  return logMailer(log);
}

/**
 * E-mails of the account flows (password reset, invite). Links point to the front (APP_URL)
 * and carry the single-use token; the body never goes to the logs.
 */
import type { MailMessage } from '../lib/mailer.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const linkTo = (appUrl: string, path: string, token: string) => `${appUrl.replace(/\/+$/, '')}${path}?token=${encodeURIComponent(token)}`;

export function resetPasswordMail(appUrl: string, to: { email: string; name: string }, token: string): MailMessage {
  const link = linkTo(appUrl, '/reset-password', token);
  return {
    to: to.email,
    subject: 'Redefinição de senha',
    text: `Olá, ${to.name}.\n\nRecebemos um pedido para redefinir a sua senha. Use o link abaixo em até 30 minutos (ele funciona uma única vez):\n\n${link}\n\nSe não foi você, ignore este e-mail: a sua senha continua a mesma.`,
    html: `<p>Olá, ${esc(to.name)}.</p><p>Recebemos um pedido para redefinir a sua senha. Use o link abaixo em até 30 minutos (ele funciona uma única vez):</p><p><a href="${esc(link)}">Redefinir minha senha</a></p><p>Se não foi você, ignore este e-mail: a sua senha continua a mesma.</p>`,
  };
}

export function inviteMail(appUrl: string, to: { email: string; name: string }, tenantName: string, token: string): MailMessage {
  const link = linkTo(appUrl, '/accept-invite', token);
  return {
    to: to.email,
    subject: `Convite para acessar ${tenantName}`,
    text: `Olá, ${to.name}.\n\nVocê foi convidado para acessar ${tenantName}. Crie a sua senha pelo link abaixo (válido por 7 dias, uso único):\n\n${link}`,
    html: `<p>Olá, ${esc(to.name)}.</p><p>Você foi convidado para acessar <strong>${esc(tenantName)}</strong>. Crie a sua senha pelo link abaixo (válido por 7 dias, uso único):</p><p><a href="${esc(link)}">Aceitar convite</a></p>`,
  };
}

// Mailversand per SMTP über Infomaniak (gleiches Postfach wie Eduskript:
// SMTP_USER=marc@eduskript.org, Absender-Alias noreply@eduskript.org).
// Ohne Öffnungs-/Klick-Tracking. Limit des Postfachs: 200 Mails/24 h, mit Eduskript geteilt.
import nodemailer from 'nodemailer'

let transport: nodemailer.Transporter | null = null

export async function sendeMail(an: string, betreff: string, html: string, tag: string): Promise<void> {
  if (!process.env.SMTP_PASSWORD) {
    console.log(`[Mail, kein SMTP_PASSWORD] an ${an}: ${betreff}`)
    return
  }
  const absender = process.env.EMAIL_FROM ?? 'noreply@eduskript.org'
  transport ??= nodemailer.createTransport({
    host: process.env.SMTP_HOST ?? 'mail.infomaniak.com',
    port: Number(process.env.SMTP_PORT ?? 465),
    secure: Number(process.env.SMTP_PORT ?? 465) === 465,
    auth: { user: process.env.SMTP_USER ?? absender, pass: process.env.SMTP_PASSWORD },
    connectionTimeout: 30000,
  })
  await transport.sendMail({
    from: { name: 'Atlas by Eduskript', address: absender },
    to: an,
    subject: betreff,
    html,
    headers: { 'X-Atlas-Tag': tag },
  })
}

import { Resend } from 'resend';
import { config } from './config.js';
import { logger } from './core.js';

export async function aiRequest(path: string, body?: object): Promise<unknown | null> {
  if (!config.aiKey) {
    logger.warn('AI service key is unavailable');
    return null;
  }
  try {
    const response = await fetch(`${config.aiUrl}/api/v1/workflows${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-Api-Key': config.aiKey, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok) return await response.json();
    logger.warn({ status: response.status }, 'AI service rejected request');
  } catch (error) {
    logger.warn({ type: (error as Error).name }, 'AI service request failed');
  }
  return null;
}

const resend = config.emailEnabled && config.emailKey ? new Resend(config.emailKey) : undefined;
const escape = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (value) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[value]!,
  );

export async function sendEmail(
  to: string,
  name: string,
  subject: string,
  message: string,
  meeting?: { start: Date; end: Date; link?: string | null },
  replyTo?: string,
) {
  if (!resend) {
    if (config.emailEnabled) logger.warn('Resend is enabled without a key');
    return;
  }
  if (!to || /^user_[^@]+@hirewise\.dev$/.test(to)) return;
  const calendarDate = (value: Date) =>
    value
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}Z$/, 'Z');
  const calendar = meeting
    ? `https://calendar.google.com/calendar/render?${new URLSearchParams({ action: 'TEMPLATE', text: subject, dates: `${calendarDate(meeting.start)}/${calendarDate(meeting.end)}`, location: meeting.link ?? '' })}`
    : undefined;
  const text = [`Hello ${name || 'there'},`, message, meeting?.link, calendar, 'HireWise']
    .filter(Boolean)
    .join('\n\n');
  try {
    const meetingLink =
      meeting?.link && /^https?:\/\//i.test(meeting.link)
        ? `<p><a href="${escape(meeting.link)}">Join interview</a></p>`
        : '';
    const result = await resend.emails.send({
      from: config.emailFrom,
      to,
      subject,
      text,
      replyTo,
      html: `<p>${escape(`Hello ${name || 'there'},`)}</p><p>${escape(message)}</p>${meetingLink}${calendar ? `<p><a href="${escape(calendar)}">Add to Google Calendar</a></p>` : ''}<p>HireWise</p>`,
    });
    if (result.error) logger.warn({ type: result.error.name }, 'email delivery failed');
  } catch (error) {
    logger.warn({ type: (error as Error).name }, 'email delivery failed');
  }
}

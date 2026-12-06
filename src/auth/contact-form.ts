/**
 * Screening for the public contact form (`POST /auth/contact`).
 *
 * The form is unauthenticated and every accepted submission becomes an email
 * in the founder's inbox, so it draws bots. The spam it drew through late 2026
 * was one browser bot filling the real form: a Gmail address with dots
 * scattered through it, a random first name, the default topic, and a message
 * of ten digits, which is just enough to pass the old ten-character minimum.
 * Three checks stop that kind of submission without asking a person to do
 * anything:
 *
 * - a honeypot field nobody sees (`website`), which form-filling bots fill;
 * - the time from the form appearing to its submission (`elapsedMs`), which a
 *   bot spends in well under a second and a person typing an address and a
 *   message never does;
 * - a message that says something: at least one word, not only digits.
 *
 * The first two answer as though the message were sent, so a bot learns
 * nothing to adapt to. The third is a rule a person can read and fix, so it
 * says what is wrong. A request without `elapsedMs` did not come from the
 * current form (a direct post, or a page loaded before this shipped), so it is
 * asked to refresh rather than silently dropped.
 */

import { validateEmail } from './utils';

/** Long enough that no form-filling script waits it out by default, short enough that no person beats it. */
export const CONTACT_MIN_FILL_MS = 3_000;

export const CONTACT_MESSAGE_MIN_LENGTH = 10;
export const CONTACT_MESSAGE_MAX_LENGTH = 2_000;
export const CONTACT_NAME_MAX_LENGTH = 100;
export const CONTACT_TOPIC_MAX_LENGTH = 100;
const CONTACT_EMAIL_MAX_LENGTH = 254;

/** Two letters in a row, in any script: a word, which a string of digits never contains. */
const HAS_WORD = /\p{L}{2}/u;

export interface ContactSubmission {
  email: string;
  name: string | null;
  topic: string | null;
  message: string;
}

export type ContactDiscardReason = 'honeypot' | 'too_fast';

export type ContactScreening =
  | { outcome: 'send'; submission: ContactSubmission }
  | { outcome: 'reject'; error: string }
  | { outcome: 'discard'; reason: ContactDiscardReason };

function optionalText(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function screenContactSubmission(body: unknown): ContactScreening {
  const fields = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  if (typeof fields.website === 'string' && fields.website.trim().length > 0) {
    return { outcome: 'discard', reason: 'honeypot' };
  }

  const elapsedMs = fields.elapsedMs;
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return { outcome: 'reject', error: 'Please refresh the page and try again.' };
  }
  if (elapsedMs < CONTACT_MIN_FILL_MS) {
    return { outcome: 'discard', reason: 'too_fast' };
  }

  const email = typeof fields.email === 'string' ? fields.email.trim() : '';
  const message = typeof fields.message === 'string' ? fields.message.trim() : '';
  if (!email || !message) {
    return { outcome: 'reject', error: 'Email and message are required' };
  }
  if (email.length > CONTACT_EMAIL_MAX_LENGTH || !validateEmail(email)) {
    return { outcome: 'reject', error: 'Invalid email format' };
  }

  const name = optionalText(fields.name);
  const topic = optionalText(fields.topic);
  // The form only ever sends text here, so anything else came from somewhere
  // that is not the current form.
  if (name === undefined || topic === undefined) {
    return { outcome: 'reject', error: 'Please refresh the page and try again.' };
  }
  if (name !== null && name.length > CONTACT_NAME_MAX_LENGTH) {
    return { outcome: 'reject', error: `Name is too long (maximum ${CONTACT_NAME_MAX_LENGTH} characters)` };
  }
  // Free text up to a length, not an allowlist: the topics are the page's to
  // change, and the email escapes whatever arrives.
  if (topic !== null && topic.length > CONTACT_TOPIC_MAX_LENGTH) {
    return { outcome: 'reject', error: `Topic is too long (maximum ${CONTACT_TOPIC_MAX_LENGTH} characters)` };
  }

  if (message.length < CONTACT_MESSAGE_MIN_LENGTH) {
    return { outcome: 'reject', error: `Message must be at least ${CONTACT_MESSAGE_MIN_LENGTH} characters long` };
  }
  if (message.length > CONTACT_MESSAGE_MAX_LENGTH) {
    return { outcome: 'reject', error: `Message is too long (maximum ${CONTACT_MESSAGE_MAX_LENGTH} characters)` };
  }
  if (!HAS_WORD.test(message)) {
    return { outcome: 'reject', error: 'Please describe what you need in a few words so we can help.' };
  }

  return { outcome: 'send', submission: { email, name, topic, message } };
}

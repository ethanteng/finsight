/**
 * The nightly sync must not undo what registration holds back: a signup still
 * waiting on its verification code stays off the list until the code is in.
 */
const findMany = jest.fn(async () => []);
jest.mock('../../prisma-client', () => ({ getPrismaClient: () => ({ user: { findMany } }) }));

import { MailerLiteSyncService } from '../../services/mailerlite-sync';

describe('MailerLite nightly sync', () => {
  const previous = { key: process.env.MAILER_LITE_API_KEY, group: process.env.MAILER_LITE_GROUP_ID };

  beforeAll(() => {
    process.env.MAILER_LITE_API_KEY = 'test-key';
    process.env.MAILER_LITE_GROUP_ID = 'all-users';
  });

  afterAll(() => {
    if (previous.key === undefined) delete process.env.MAILER_LITE_API_KEY;
    else process.env.MAILER_LITE_API_KEY = previous.key;
    if (previous.group === undefined) delete process.env.MAILER_LITE_GROUP_ID;
    else process.env.MAILER_LITE_GROUP_ID = previous.group;
  });

  it('skips accounts still waiting on their verification code', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});

    await new MailerLiteSyncService().syncAllUsers();

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { emailVerificationPending: false } }),
    );
  });
});

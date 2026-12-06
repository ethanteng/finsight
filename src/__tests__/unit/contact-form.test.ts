/**
 * `POST /auth/contact` and the email it sends.
 *
 * The form is public and every accepted message lands in the founder's inbox,
 * so the route has to turn away the bot that was filling it (a ten-digit
 * message, submitted the moment the page loads) without turning away a person,
 * and must never let what a visitor typed become HTML in that email.
 */
import express from 'express';
import request from 'supertest';

const sendContactEmail = jest.fn<Promise<boolean>, unknown[]>(async () => true);
jest.mock('../../auth/resend-email', () => ({
  ...jest.requireActual('../../auth/resend-email'),
  sendContactEmail: (...args: unknown[]) => sendContactEmail(...args),
}));

const resendSend = jest.fn(async () => ({ data: { id: 'email-1' }, error: null }));
jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({ emails: { send: resendSend } })),
}));
jest.mock('../../services/stripe', () => ({ stripeService: {} }));
jest.mock('../../services/mailerlite-subscribe', () => ({
  ...jest.requireActual('../../services/mailerlite-subscribe'),
  subscribeToMailerLite: jest.fn(async () => 'skipped'),
}));
jest.mock('../../services/calculator-first-decision', () => ({
  resolveCalculatorLead: jest.fn(async () => null),
  seedFirstDecisionFromLead: jest.fn(async () => 'no-lead'),
}));
jest.mock('../../prisma-client', () => ({ getPrismaClient: () => ({}) }));

/** A fresh router each time, so the per-address rate limit starts empty. */
function buildApp() {
  let router: express.Router | undefined;
  jest.isolateModules(() => {
    router = require('../../auth/routes').default;
  });
  const app = express();
  app.use(express.json());
  app.use('/auth', router!);
  return app;
}

const person = {
  email: 'reader@example.com',
  name: 'Sam',
  topic: 'Technical support',
  message: 'The app is not loading for me.',
  website: '',
  elapsedMs: 42_000,
};

beforeEach(() => {
  sendContactEmail.mockClear();
  resendSend.mockClear();
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('POST /auth/contact', () => {
  it("sends a person's message with its name and topic", async () => {
    const res = await request(buildApp()).post('/auth/contact').send(person);

    expect(res.status).toBe(200);
    expect(sendContactEmail).toHaveBeenCalledWith({
      email: 'reader@example.com',
      name: 'Sam',
      topic: 'Technical support',
      message: 'The app is not loading for me.',
    });
  });

  it('refuses the bot submission that was reaching the inbox: a message of digits', async () => {
    const res = await request(buildApp()).post('/auth/contact').send({
      ...person,
      email: 'x.q.u.f.a.4.3.9@gmail.com',
      name: 'Gncg',
      topic: 'Product question',
      message: '6262887262',
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/in a few words/);
    expect(sendContactEmail).not.toHaveBeenCalled();
  });

  it('accepts a short message in a script without spaces between words', async () => {
    const res = await request(buildApp())
      .post('/auth/contact')
      .send({ ...person, message: '我的账户无法连接银行，请帮忙。' });

    expect(res.status).toBe(200);
    expect(sendContactEmail).toHaveBeenCalledTimes(1);
  });

  it('answers a filled honeypot as sent, and sends nothing', async () => {
    const res = await request(buildApp())
      .post('/auth/contact')
      .send({ ...person, website: 'https://spam.example' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ message: 'Contact message sent successfully' });
    expect(sendContactEmail).not.toHaveBeenCalled();
  });

  it('answers a submission faster than a person could type as sent, and sends nothing', async () => {
    const res = await request(buildApp())
      .post('/auth/contact')
      .send({ ...person, elapsedMs: 800 });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ message: 'Contact message sent successfully' });
    expect(sendContactEmail).not.toHaveBeenCalled();
  });

  it('asks a request that did not come from the current form to refresh', async () => {
    const { elapsedMs: _omitted, ...withoutTiming } = person;
    const res = await request(buildApp()).post('/auth/contact').send(withoutTiming);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/refresh/i);
    expect(sendContactEmail).not.toHaveBeenCalled();
  });

  it('still requires an email address and a message of reasonable length', async () => {
    const app = buildApp();

    const noEmail = await request(app).post('/auth/contact').send({ ...person, email: '' });
    const badEmail = await request(app).post('/auth/contact').send({ ...person, email: 'not-an-address' });
    const tooShort = await request(app).post('/auth/contact').send({ ...person, message: 'Help me' });
    const tooLong = await request(app).post('/auth/contact').send({ ...person, message: 'word '.repeat(500) });

    expect([noEmail.status, badEmail.status, tooShort.status, tooLong.status]).toEqual([400, 400, 400, 400]);
    expect(sendContactEmail).not.toHaveBeenCalled();
  });

  it('says what is wrong with a name or topic, and asks a non-form client to refresh', async () => {
    const app = buildApp();

    const longName = await request(app).post('/auth/contact').send({ ...person, name: 'n'.repeat(101) });
    const longTopic = await request(app).post('/auth/contact').send({ ...person, topic: 't'.repeat(101) });
    const objectTopic = await request(app).post('/auth/contact').send({ ...person, topic: { pick: 1 } });

    expect(longName.status).toBe(400);
    expect(longName.body.error).toMatch(/Name is too long/);
    expect(longTopic.status).toBe(400);
    expect(longTopic.body.error).toMatch(/Topic is too long/);
    expect(objectTopic.status).toBe(400);
    expect(objectTopic.body.error).toMatch(/refresh/i);
    expect(sendContactEmail).not.toHaveBeenCalled();
  });

  it('limits how many messages one address can send in an hour', async () => {
    const app = buildApp();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await request(app).post('/auth/contact').send(person);
      statuses.push(res.status);
    }

    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(sendContactEmail).toHaveBeenCalledTimes(5);
  });
});

describe('sendContactEmail', () => {
  const env = { ...process.env };

  beforeEach(() => {
    process.env.RESEND_API_KEY = 're_test';
    process.env.ADMIN_EMAILS = 'founder@example.com';
  });

  afterEach(() => {
    process.env = { ...env };
  });

  it('escapes everything the visitor typed', async () => {
    const { sendContactEmail: realSend } = jest.requireActual('../../auth/resend-email');

    const sent = await realSend({
      email: 'reader@example.com',
      name: '<b>Sam</b>',
      topic: 'Technical support',
      message: 'Click <a href="https://spam.example">here</a> & win',
    });

    expect(sent).toBe(true);
    const html = (resendSend.mock.calls[0] as unknown as [{ html: string }])[0].html;
    expect(html).not.toContain('<a href="https://spam.example">');
    expect(html).not.toContain('<b>Sam</b>');
    expect(html).toContain('Click &lt;a href=&quot;https://spam.example&quot;&gt;here&lt;/a&gt; &amp; win');
    expect(html).toContain('<strong>Name:</strong> &lt;b&gt;Sam&lt;/b&gt;');
    expect(html).toContain('<strong>Topic:</strong> Technical support');
  });
});

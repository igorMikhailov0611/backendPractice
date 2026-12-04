import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { LoginDto } from './login.dto';

const check = async (body: Record<string, unknown>) => {
  const dto = plainToInstance(LoginDto, body);
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { dto, fields: errors.map((e) => e.property) };
};

describe('LoginDto', () => {
  it('normalizes the email (trim + lowercase)', async () => {
    const { dto, fields } = await check({
      email: '  User@Example.COM ',
      password: 'x',
    });

    expect(fields).toEqual([]);
    expect(dto.email).toBe('user@example.com');
  });

  it('keeps the password exactly as sent, spaces included', async () => {
    const { dto, fields } = await check({
      email: 'a@example.com',
      password: '  pass  ',
    });

    expect(fields).toEqual([]);
    expect(dto.password).toBe('  pass  ');
  });

  it('applies no password policy (a short, digit-less password is accepted)', async () => {
    const { fields } = await check({ email: 'a@example.com', password: 'a' });

    expect(fields).toEqual([]);
  });

  it.each([
    ['empty password', { email: 'a@example.com', password: '' }, 'password'],
    [
      '129-char password',
      { email: 'a@example.com', password: 'a'.repeat(129) },
      'password',
    ],
    [
      'non-string password',
      { email: 'a@example.com', password: 12345678 },
      'password',
    ],
    ['missing password', { email: 'a@example.com' }, 'password'],
    ['invalid email', { email: 'not-an-email', password: 'x' }, 'email'],
    [
      'unknown field',
      { email: 'a@example.com', password: 'x', role: 'admin' },
      'role',
    ],
  ])('rejects %s', async (_name, body, field) => {
    const { fields } = await check(body);

    expect(fields).toContain(field);
  });

  it('accepts a 128-char password', async () => {
    const { fields } = await check({
      email: 'a@example.com',
      password: 'a'.repeat(128),
    });

    expect(fields).toEqual([]);
  });
});

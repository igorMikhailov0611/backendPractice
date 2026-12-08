import { rejectionAuditLine, RejectionFacts } from './admin-audit.interceptor';

const ACTOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const facts = (over: Partial<RejectionFacts> = {}): RejectionFacts => ({
  method: 'POST',
  entity: 'role',
  rawId: undefined,
  actorUserId: ACTOR,
  result: 400,
  alreadyAudited: false,
  ...over,
});

describe('rejectionAuditLine', () => {
  it('already logged by audited() → null (each rejection exactly once)', () => {
    expect(rejectionAuditLine(facts({ alreadyAudited: true }))).toBeNull();
  });

  it('POST rejected by the ValidationPipe → the same format as audited(), op=create, id=-', () => {
    expect(rejectionAuditLine(facts())).toBe(
      `rbac.admin actorUserId=${ACTOR} op=create entity=role id=- version=- result=400`,
    );
  });

  it.each([
    ['PUT', 'replace'],
    ['DELETE', 'delete'],
  ])('%s with a valid UUID → op=%s and the id', (method, op) => {
    expect(
      rejectionAuditLine(facts({ method, rawId: ID, entity: 'grant' })),
    ).toBe(
      `rbac.admin actorUserId=${ACTOR} op=${op} entity=grant id=${ID} version=- result=400`,
    );
  });

  it.each([
    ['not a UUID', 'not-a-uuid'],
    [
      'a log-injection attempt',
      `x\nrbac.admin actorUserId=${ACTOR} result=200`,
    ],
    ['spaces that would fake a field', 'x result=200'],
  ])('a raw id that is %s is never written to the log → id=-', (_l, rawId) => {
    const line = rejectionAuditLine(facts({ method: 'PUT', rawId }))!;

    expect(line).toContain(' id=- ');
    expect(line).not.toContain('\n');
    expect(line).not.toContain('result=200');
  });

  it('GET rejected by a pipe → op=read (a rejected admin read is audited too)', () => {
    expect(
      rejectionAuditLine(
        facts({ method: 'GET', entity: 'user_roles', rawId: 'nope' }),
      ),
    ).toBe(
      `rbac.admin actorUserId=${ACTOR} op=read entity=user_roles id=- version=- result=400`,
    );
  });

  it('an HTTP method with no audit op (e.g. PATCH) → null, never a raw verb in the log', () => {
    expect(rejectionAuditLine(facts({ method: 'PATCH' }))).toBeNull();
  });

  it('PUT on user_roles keeps the entity name the service uses', () => {
    expect(
      rejectionAuditLine(
        facts({ method: 'PUT', entity: 'user_roles', rawId: ID, result: 404 }),
      ),
    ).toBe(
      `rbac.admin actorUserId=${ACTOR} op=replace entity=user_roles id=${ID} version=- result=404`,
    );
  });
});

import { hasStoredFile } from './has-stored-file';
import { TransformationStorageStatus } from './transformation.entity';

const UNTIL = new Date('2027-01-01T00:00:00.000Z');
const { Available, Error, NotRequested, Pending } = TransformationStorageStatus;

describe('hasStoredFile', () => {
  it.each([
    [-1, true],
    [0, false],
    [1, false],
  ])('available, %i ms after its expiry → %s', (ms, expected) => {
    expect(hasStoredFile(Available, UNTIL, UNTIL.getTime() + ms)).toBe(
      expected,
    );
  });

  it.each([NotRequested, Pending, Error])('%s → false', (status) => {
    expect(hasStoredFile(status, null)).toBe(false);
  });
});

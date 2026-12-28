import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { REQUIRED_ERASERS } from '@/modules/users/deletion/user-data-eraser';

import { Transformation } from './transformation.entity';
import { TransformationsEraser } from './transformations.eraser';

const USER_ID = '6f1c2d3e-0000-4000-8000-000000000042';

describe('TransformationsEraser', () => {
  let eraser: TransformationsEraser;
  const repository = { delete: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        TransformationsEraser,
        { provide: getRepositoryToken(Transformation), useValue: repository },
      ],
    }).compile();
    eraser = moduleRef.get(TransformationsEraser);
  });

  it('is registered under a name readiness requires', () => {
    expect(REQUIRED_ERASERS).toContain(eraser.name);
  });

  it.each([3, 0])(
    "deletes only this user's rows; %i deleted → succeeded",
    async (affected) => {
      repository.delete.mockResolvedValue({ affected });

      expect(await eraser.erase(USER_ID)).toEqual({
        result: 'succeeded',
        code: 'transformations_deleted',
      });
      expect(repository.delete).toHaveBeenCalledWith({ userId: USER_ID });
    },
  );

  it('a database error propagates (the worker turns it into a retry)', async () => {
    repository.delete.mockRejectedValue(new Error('connection lost'));

    await expect(eraser.erase(USER_ID)).rejects.toThrow('connection lost');
  });
});

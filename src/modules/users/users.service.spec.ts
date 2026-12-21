import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { User, UserStatus } from './entities/user.entity';
import { UsersService } from './users.service';

describe('UsersService', () => {
  let service: UsersService;
  const repo = {
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    update: jest.fn(),
  };

  beforeEach(async () => {
    jest.resetAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        UsersService,
        { provide: getRepositoryToken(User), useValue: repo },
      ],
    }).compile();

    service = moduleRef.get(UsersService);
  });

  it('findByEmail looks the user up by the exact (already normalized) email', async () => {
    const user = { id: 'u1', email: 'a@example.com' } as User;
    repo.findOneBy.mockResolvedValue(user);

    await expect(service.findByEmail('a@example.com')).resolves.toBe(user);
    expect(repo.findOneBy).toHaveBeenCalledWith({ email: 'a@example.com' });
  });

  it('findByEmail returns null when there is no such user', async () => {
    repo.findOneBy.mockResolvedValue(null);

    await expect(service.findByEmail('nobody@example.com')).resolves.toBeNull();
  });

  describe('findProfileById (explicit select, viewing plan)', () => {
    it('selects the 7 profile sources + photo_key, and never password_hash', async () => {
      repo.findOne.mockResolvedValue(null);

      await service.findProfileById('u1');

      expect(repo.findOne).toHaveBeenCalledWith({
        where: { id: 'u1' },
        select: {
          id: true,
          email: true,
          displayName: true,
          photoKey: true,
          status: true,
          createdAt: true,
          updatedAt: true,
        },
      });
    });

    it('returns the row, or null when there is no such user', async () => {
      const found = { id: 'u1' };
      repo.findOne.mockResolvedValueOnce(found).mockResolvedValueOnce(null);

      await expect(service.findProfileById('u1')).resolves.toBe(found);
      await expect(service.findProfileById('u2')).resolves.toBeNull();
    });
  });

  describe('findPhotoRefById', () => {
    it('selects only id, status and photo_key', async () => {
      const found = { id: 'u1', status: UserStatus.Active, photoKey: 'k' };
      repo.findOne.mockResolvedValue(found);

      await expect(service.findPhotoRefById('u1')).resolves.toBe(found);
      expect(repo.findOne).toHaveBeenCalledWith({
        where: { id: 'u1' },
        select: { id: true, status: true, photoKey: true },
      });
    });
  });

  it('create builds the entity and saves it', async () => {
    const data = {
      email: 'a@example.com',
      passwordHash: '$argon2id$...',
      status: UserStatus.Active,
    };
    const entity = { ...data } as User;
    const saved = { ...data, id: 'u1' } as User;
    repo.create.mockReturnValue(entity);
    repo.save.mockResolvedValue(saved);

    await expect(service.create(data)).resolves.toBe(saved);
    expect(repo.create).toHaveBeenCalledWith(data);
    expect(repo.save).toHaveBeenCalledWith(entity);
  });

  it('findById looks the user up by id', async () => {
    await service.findById('u1');

    expect(repo.findOneBy).toHaveBeenCalledWith({ id: 'u1' });
  });

  it('findStatusById (every protected request) selects only id and status, never the hash', async () => {
    await service.findStatusById('u1');

    expect(repo.findOne).toHaveBeenCalledWith({
      where: { id: 'u1' },
      select: { id: true, status: true },
    });
  });

  it('lockById takes a row write lock (SELECT … FOR UPDATE), the per-user login mutex', async () => {
    await service.lockById('u1');

    expect(repo.findOne).toHaveBeenCalledWith({
      where: { id: 'u1' },
      lock: { mode: 'pessimistic_write' },
    });
  });

  it('activate sets the status to active', async () => {
    await service.activate('u1');

    expect(repo.update).toHaveBeenCalledWith('u1', {
      status: UserStatus.Active,
    });
  });
});

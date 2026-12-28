import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsOptional,
  IsString,
  Matches,
  ValidateBy,
  ValidateIf,
} from 'class-validator';

import { UserStatus } from '../entities/user.entity';
import {
  LIST_ORDERS,
  LIST_SEARCH_FIELDS,
  LIST_SORTS,
  type ListOrder,
  type ListSearchField,
  type ListSort,
  type NormalizedListQuery,
} from '../listing/user-list.types';
import { isValidDisplayName, normalizeDisplayName } from './display-name';

export const LIST_DEFAULT_LIMIT = 20;
/** 1–100 written plainly: no sign, no leading zero, no exponent, no spaces. */
const LIMIT_PATTERN = /^(?:[1-9]\d?|100)$/;
/** `searchBy=id`: the same alphabet as the `userId` path param; compared exactly, no conversion. */
const ID_QUERY = /^[A-Za-z0-9_-]{1,128}$/;
/** `searchBy=email` after trim + lowercase: 3–254 visible ASCII (0x21–0x7E), so no spaces or controls. */
const EMAIL_QUERY = /^[\x21-\x7E]{3,254}$/;
const NAME_QUERY_MIN_CODE_POINTS = 3;

const STATUSES = Object.values(UserStatus);

/**
 * `q` as the database will compare it (listing doc 1.3.1 "Search validation"). It depends on the
 * RAW `searchBy`, so it's applied in @Transform, which sees the whole plain object. An unknown
 * `searchBy` leaves `q` as sent; that request fails on `searchBy` anyway.
 */
export const normalizeListQ = (searchBy: unknown, q: string): string => {
  if (searchBy === 'email') return q.trim().toLowerCase();
  if (searchBy === 'displayName') return normalizeDisplayName(q);
  return q;
};

/** Called with the normalized `q`. Each field has its own rules; an unknown field never passes. */
export const isValidListQ = (searchBy: unknown, q: string): boolean => {
  switch (searchBy) {
    case 'id':
      return ID_QUERY.test(q);
    case 'email':
      return EMAIL_QUERY.test(q);
    case 'displayName':
      // Code points, not UTF-16 units: 'Ёж😀' is 3. Upper bound + control chars: the profile rule.
      return (
        [...q].length >= NAME_QUERY_MIN_CODE_POINTS && isValidDisplayName(q)
      );
    default:
      return false;
  }
};

/**
 * Query of `GET /admin/users` (listing doc 1.3.1). Runs in the global ValidationPipe, which Nest
 * calls AFTER the guards, so a caller without `users@list` gets 403 before any of these rules.
 *
 * Every field is `@IsString`: Fastify turns a repeated parameter (`?status=a&status=b`) into an
 * array, which fails here → 400. Unknown parameters → 400 via `forbidNonWhitelisted`.
 * The pipe keeps strings; `toNormalizedListQuery` applies the defaults and the number conversion.
 */
export class ListUsersQueryDto {
  @ApiPropertyOptional({
    description:
      'Opaque `nextCursor` from the previous page. All other parameters must equal the first page.',
  })
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiPropertyOptional({
    type: 'integer',
    minimum: 1,
    maximum: 100,
    default: LIST_DEFAULT_LIMIT,
  })
  @IsOptional()
  @IsString()
  @Matches(LIMIT_PATTERN, { message: 'limit must be an integer from 1 to 100' })
  limit?: string;

  @ApiPropertyOptional({
    enum: LIST_SEARCH_FIELDS,
    description: 'Sent together with `q`, or neither is sent.',
  })
  @ValidateIf(
    (o: ListUsersQueryDto) => o.searchBy !== undefined || o.q !== undefined,
  )
  @IsString({ message: 'searchBy and q must be sent together' })
  @IsIn(LIST_SEARCH_FIELDS)
  searchBy?: string;

  @ApiPropertyOptional({
    description:
      '`id`: 1–128 of A-Z a-z 0-9 _ -, exact. `email`: trimmed + lowercased, 3–254 visible ASCII, ' +
      'literal prefix. `displayName`: trimmed + NFC, 3–80 characters, literal prefix, case-insensitive.',
  })
  @Transform(
    ({ value, obj }: { value: unknown; obj: { searchBy?: unknown } }) =>
      typeof value === 'string' ? normalizeListQ(obj.searchBy, value) : value,
  )
  @ValidateIf(
    (o: ListUsersQueryDto) => o.q !== undefined || o.searchBy !== undefined,
  )
  @IsString({ message: 'searchBy and q must be sent together' })
  @ValidateBy({
    name: 'isListQ',
    validator: {
      validate: (value: unknown, args) =>
        typeof value === 'string' &&
        isValidListQ((args?.object as ListUsersQueryDto).searchBy, value),
      defaultMessage: () => 'q does not match the rules of searchBy',
    },
  })
  q?: string;

  @ApiPropertyOptional({ enum: STATUSES })
  @IsOptional()
  @IsString()
  @IsIn(STATUSES)
  status?: string;

  @ApiPropertyOptional({ enum: LIST_SORTS, default: 'createdAt' })
  @IsOptional()
  @IsString()
  @IsIn(LIST_SORTS)
  sort?: string;

  @ApiPropertyOptional({ enum: LIST_ORDERS, default: 'desc' })
  @IsOptional()
  @IsString()
  @IsIn(LIST_ORDERS)
  order?: string;
}

/**
 * A VALIDATED dto → the canonical query the cursor hashes and the service runs. Defaults:
 * limit 20, createdAt, desc. The casts are safe only after the pipe has passed the dto.
 */
export const toNormalizedListQuery = (
  dto: ListUsersQueryDto,
): NormalizedListQuery => ({
  limit: dto.limit === undefined ? LIST_DEFAULT_LIMIT : Number(dto.limit),
  ...(dto.searchBy !== undefined && {
    searchBy: dto.searchBy as ListSearchField,
    q: dto.q,
  }),
  ...(dto.status !== undefined && { status: dto.status as UserStatus }),
  sort: (dto.sort ?? 'createdAt') as ListSort,
  order: (dto.order ?? 'desc') as ListOrder,
});

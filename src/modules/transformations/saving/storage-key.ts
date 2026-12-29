import { randomBytes } from 'node:crypto';

const PREFIX = 'transformations/';

/**
 * 256 random bits + the extension (spec §5 "a cryptographically random key"). No user id and no
 * original name: the key says nothing about its owner and cannot be guessed.
 */
export const newFileName = (extension: string): string =>
  `${randomBytes(32).toString('hex')}.${extension}`;

/**
 * The local copy and the stored object share their name. So the object of a local file can be found,
 * and deleted, even when its history row is gone.
 */
export const storageKeyOf = (fileName: string): string => PREFIX + fileName;

/** The other direction: which local copy belongs to a row. */
export const fileNameOf = (storageKey: string): string =>
  storageKey.slice(PREFIX.length);

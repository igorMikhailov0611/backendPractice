import { TransformationStorageStatus } from './transformation.entity';

/**
 * Is there a file to download at this moment? The history (`hasStoredFile`) and the download both ask
 * here, so the history can never offer a file that the download then refuses.
 *
 * The expiry counts from the exact moment, not from the daily cleanup: until that has run, an expired row
 * is still `available`.
 */
export const hasStoredFile = (
  storageStatus: TransformationStorageStatus,
  storedFileUntil: Date | null,
  now = Date.now(),
): boolean =>
  storageStatus === TransformationStorageStatus.Available &&
  storedFileUntil !== null &&
  storedFileUntil.getTime() > now;

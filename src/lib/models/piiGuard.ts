import {
  PiiUnavailableError,
  scrubPii as coreScrubPii,
  type PiiScrubResult,
} from '@agent-fabric/models/pii-guard';
import { modelSlotRunner } from './roles';

export type { PiiScrubResult };

/**
 * Masks PII from outbound search queries using the configured `pii_guard` role.
 * An enabled role that does not fail open never lets unchecked text through,
 * also while it has no model (core alone would pass the text on).
 */
export async function scrubPii(text: string): Promise<PiiScrubResult> {
  const slot = modelSlotRunner.getRoleSlot('pii_guard');
  if (text.trim() && slot?.enabled && slot.targets.length === 0 && slot.failOpen !== true) {
    throw new PiiUnavailableError();
  }
  return coreScrubPii(text, modelSlotRunner);
}

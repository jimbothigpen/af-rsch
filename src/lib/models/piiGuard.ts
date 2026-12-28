import {
  scrubPii as coreScrubPii,
  type PiiScrubResult,
} from '@agent-fabric/models/pii-guard';
import { modelSlotRunner } from './roles';

export type { PiiScrubResult };

/**
 * Masks PII from outbound search queries using the configured `pii_guard` role.
 * Fails open by default (`slot.failOpen !== false`) so an unavailable PII model
 * never blocks web searches unless fail-closed mode is configured.
 */
export function scrubPii(text: string): Promise<PiiScrubResult> {
  return coreScrubPii(text, modelSlotRunner);
}

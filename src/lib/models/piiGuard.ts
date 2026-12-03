import {
  circuitKey,
  createHttpStatusError,
  getModelRolesConfig,
  isCircuitOpen,
  prioritizeByLlamaSlotAvailability,
  recordTargetFailure,
  recordTargetSuccess,
  resolveGatewayEndpoint,
} from './roles';

export interface PiiScrubResult {
  text: string;
  redacted: boolean;
  entityTypes: string[];
  degraded: boolean;
}

const PII_SYSTEM_PROMPT =
  'Detect and redact personally identifiable information (emails, phone numbers, SSNs, street addresses, credit cards, API keys/passwords, personal full names tied to private records) from the user text. Preserve search intent. Return ONLY valid JSON: {"redactedText":"...","hadPii":boolean,"entityTypes":["..."]}.';

/**
 * Masks PII from outbound search queries using the configured `piiGuard` role.
 * Fails open by default (`slot.failOpen !== false`) so an unavailable PII model
 * never blocks web searches.
 */
export async function scrubPii(text: string): Promise<PiiScrubResult> {
  if (!text || text.trim() === '') {
    return { text, redacted: false, entityTypes: [], degraded: false };
  }

  const slot = getModelRolesConfig().piiGuard;
  if (!slot.enabled || slot.targets.length === 0) {
    return { text, redacted: false, entityTypes: [], degraded: false };
  }

  const healthy = slot.targets.filter(
    (t) => !isCircuitOpen(circuitKey('piiGuard', t)),
  );
  const candidates = await prioritizeByLlamaSlotAvailability(
    healthy.length > 0 ? healthy : slot.targets,
    (t) => resolveGatewayEndpoint(t, 4000),
  );

  for (const target of candidates) {
    const cKey = circuitKey('piiGuard', target);
    const endpoint = resolveGatewayEndpoint(target, 4000);
    if (!endpoint) continue;

    try {
      const res = await fetch(`${endpoint.baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...endpoint.headers,
        },
        body: JSON.stringify({
          model: endpoint.modelKey,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: PII_SYSTEM_PROMPT },
            { role: 'user', content: text },
          ],
        }),
        signal: AbortSignal.timeout(endpoint.timeoutMs),
      });

      if (!res.ok) {
        throw createHttpStatusError(res);
      }

      const payload = await res.json();
      const rawContent = payload?.choices?.[0]?.message?.content;
      if (typeof rawContent !== 'string' || rawContent.trim() === '') {
        throw new Error('Empty PII guard response');
      }

      const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
      const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : rawContent) as {
        redactedText?: string;
        hadPii?: boolean;
        entityTypes?: string[];
      };

      const redactedText =
        typeof parsed.redactedText === 'string' && parsed.redactedText.trim()
          ? parsed.redactedText.trim()
          : text;
      const hadPii = Boolean(parsed.hadPii) && redactedText !== text;
      const entityTypes = Array.isArray(parsed.entityTypes)
        ? parsed.entityTypes.map(String)
        : [];

      recordTargetSuccess(cKey);
      return {
        text: redactedText,
        redacted: hadPii,
        entityTypes,
        degraded: false,
      };
    } catch (err) {
      recordTargetFailure(cKey, err);
      console.warn(
        `PII guard target "${target.modelKey}" failed (fail-open=${slot.failOpen}):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  if (!slot.failOpen) {
    throw new Error('PII guard unavailable and fail-closed mode is enabled.');
  }

  return { text, redacted: false, entityTypes: [], degraded: true };
}

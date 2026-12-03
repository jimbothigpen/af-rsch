import z from 'zod';
import BaseLLM from './base/llm';
import {
  GenerateObjectInput,
  GenerateTextInput,
  GenerateTextOutput,
  StreamTextOutput,
} from './types';
import {
  isCircuitOpen,
  prioritizeByLlamaSlotAvailability,
  recordTargetFailure,
  recordTargetSuccess,
} from './roles';

export interface FallbackCandidate {
  key: string;
  modelKey: string;
  probeEndpoint?: {
    baseURL: string;
    modelKey: string;
    headers?: Record<string, string>;
  };
  load: () => Promise<BaseLLM<any>>;
}

export interface FallbackLLMConfig {
  role: string;
  candidates: FallbackCandidate[];
  fallbackLlm?: BaseLLM<any>;
}

class FallbackLLM extends BaseLLM<FallbackLLMConfig> {
  private candidates: FallbackCandidate[];
  private fallbackLlm?: BaseLLM<any>;
  private role: string;
  private lastUsedLabel: string | null = null;

  constructor(config: FallbackLLMConfig) {
    super(config);
    this.role = config.role;
    this.candidates = config.candidates;
    this.fallbackLlm = config.fallbackLlm;
  }

  private formatCandidateLabel(candidate: FallbackCandidate): string {
    // candidate.key is typically "<providerId>:<modelKey>" or "auto:<modelKey>"
    const sepIdx = candidate.key.indexOf(':');
    const providerPart = sepIdx > 0 ? candidate.key.slice(0, sepIdx) : '';
    const shortProvider =
      providerPart && providerPart !== 'auto'
        ? providerPart.length > 20
          ? providerPart.slice(0, 8)
          : providerPart
        : '';
    return shortProvider
      ? `${candidate.modelKey} @ ${shortProvider}`
      : candidate.modelKey;
  }

  getLastUsedLabel(): string | null {
    return this.lastUsedLabel;
  }

  getBaseFallback(): BaseLLM<any> | undefined {
    let cur = this.fallbackLlm;
    while (cur instanceof FallbackLLM) {
      cur = cur.fallbackLlm;
    }
    return cur;
  }

  private async getOrderedCandidates(): Promise<FallbackCandidate[]> {
    const healthy = this.candidates.filter((c) => !isCircuitOpen(c.key));
    const base = healthy.length > 0 ? healthy : this.candidates;
    return prioritizeByLlamaSlotAvailability(base, (c) => c.probeEndpoint || null);
  }

  async generateText(input: GenerateTextInput): Promise<GenerateTextOutput> {
    let lastError: unknown;
    for (const candidate of await this.getOrderedCandidates()) {
      try {
        const llm = await candidate.load();
        const res = await llm.generateText(input);
        recordTargetSuccess(candidate.key);
        this.lastUsedLabel = this.formatCandidateLabel(candidate);
        return res;
      } catch (err) {
        lastError = err;
        const cooldownMs = recordTargetFailure(candidate.key, err);
        console.warn(
          `Role "${this.role}" target "${candidate.modelKey}" failed (generateText, cooldown=${Math.round(cooldownMs / 1000)}s), trying fallback:`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    if (this.fallbackLlm) {
      return this.fallbackLlm.generateText(input);
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`All targets failed for role "${this.role}"`);
  }

  async *streamText(
    input: GenerateTextInput,
  ): AsyncGenerator<StreamTextOutput> {
    let lastError: unknown;
    for (const candidate of await this.getOrderedCandidates()) {
      let emittedAny = false;
      try {
        const llm = await candidate.load();
        for await (const chunk of llm.streamText(input)) {
          emittedAny = true;
          yield chunk;
        }
        recordTargetSuccess(candidate.key);
        this.lastUsedLabel = this.formatCandidateLabel(candidate);
        return;
      } catch (err) {
        lastError = err;
        const cooldownMs = recordTargetFailure(candidate.key, err);
        console.warn(
          `Role "${this.role}" target "${candidate.modelKey}" failed (streamText, cooldown=${Math.round(cooldownMs / 1000)}s), trying fallback:`,
          err instanceof Error ? err.message : err,
        );
        if (emittedAny) {
          throw err;
        }
      }
    }

    if (this.fallbackLlm) {
      yield* this.fallbackLlm.streamText(input);
      return;
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`All targets failed for role "${this.role}"`);
  }

  async generateObject<T>(input: GenerateObjectInput): Promise<z.infer<T>> {
    let lastError: unknown;
    for (const candidate of await this.getOrderedCandidates()) {
      try {
        const llm = await candidate.load();
        const res = await llm.generateObject<T>(input);
        recordTargetSuccess(candidate.key);
        this.lastUsedLabel = this.formatCandidateLabel(candidate);
        return res;
      } catch (err) {
        lastError = err;
        const cooldownMs = recordTargetFailure(candidate.key, err);
        console.warn(
          `Role "${this.role}" target "${candidate.modelKey}" failed (generateObject, cooldown=${Math.round(cooldownMs / 1000)}s), trying fallback:`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    if (this.fallbackLlm) {
      return this.fallbackLlm.generateObject<T>(input);
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`All targets failed for role "${this.role}"`);
  }

  async *streamObject<T>(
    input: GenerateObjectInput,
  ): AsyncGenerator<Partial<z.infer<T>>> {
    let lastError: unknown;
    for (const candidate of await this.getOrderedCandidates()) {
      let emittedAny = false;
      try {
        const llm = await candidate.load();
        for await (const chunk of llm.streamObject<T>(input)) {
          emittedAny = true;
          yield chunk;
        }
        recordTargetSuccess(candidate.key);
        this.lastUsedLabel = this.formatCandidateLabel(candidate);
        return;
      } catch (err) {
        lastError = err;
        const cooldownMs = recordTargetFailure(candidate.key, err);
        console.warn(
          `Role "${this.role}" target "${candidate.modelKey}" failed (streamObject, cooldown=${Math.round(cooldownMs / 1000)}s), trying fallback:`,
          err instanceof Error ? err.message : err,
        );
        if (emittedAny) {
          throw err;
        }
      }
    }

    if (this.fallbackLlm) {
      yield* this.fallbackLlm.streamObject<T>(input);
      return;
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`All targets failed for role "${this.role}"`);
  }
}

export default FallbackLLM;

import Anthropic from '@anthropic-ai/sdk';

import type { Completion, ProviderEvent, StopReason, Usage } from '../types.ts';
import { ProviderError, errorFromStatus, type Provider, type ProviderRequest } from './provider.ts';

export interface AnthropicOptions {
  apiKey: string;
  baseURL?: string | undefined;
  /** For tests: a fetch that never touches the network. */
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * Claude through the official SDK. The SDK's own retries are switched off: retrying,
 * backoff and fallback are the router's job, and doing them twice multiplies the wait.
 */
export class AnthropicProvider implements Provider {
  readonly name: string;
  private readonly client: Anthropic;
  private readonly now: () => number;

  constructor(name: string, options: AnthropicOptions) {
    this.name = name;
    this.now = options.now ?? Date.now;
    this.client = new Anthropic({
      apiKey: options.apiKey,
      ...(options.baseURL ? { baseURL: options.baseURL } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      maxRetries: 0,
    });
  }

  private params(model: string, request: ProviderRequest) {
    return {
      model,
      max_tokens: request.max_tokens,
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
      ...(request.system ? { system: request.system } : {}),
    };
  }

  async complete(
    model: string,
    request: ProviderRequest,
    signal: AbortSignal,
  ): Promise<Completion> {
    try {
      const message = await this.client.messages.create(this.params(model, request), { signal });
      const content = message.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('');
      return {
        content,
        stop_reason: mapStopReason(message.stop_reason),
        usage: {
          input_tokens: message.usage.input_tokens,
          output_tokens: message.usage.output_tokens,
        },
      };
    } catch (err) {
      throw this.translate(err);
    }
  }

  async *stream(
    model: string,
    request: ProviderRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    const usage: Usage = { input_tokens: 0, output_tokens: 0 };
    let stopReason: StopReason = 'other';
    try {
      const events = await this.client.messages.create(
        { ...this.params(model, request), stream: true },
        { signal },
      );
      for await (const event of events) {
        switch (event.type) {
          case 'message_start':
            usage.input_tokens = event.message.usage.input_tokens;
            break;
          case 'content_block_delta':
            if (event.delta.type === 'text_delta') yield { type: 'delta', text: event.delta.text };
            break;
          case 'message_delta':
            // Counts on message_delta are cumulative, so take them as they come.
            usage.output_tokens = event.usage.output_tokens;
            if (event.usage.input_tokens != null) usage.input_tokens = event.usage.input_tokens;
            stopReason = mapStopReason(event.delta.stop_reason);
            break;
          default:
            break;
        }
      }
    } catch (err) {
      throw this.translate(err);
    }
    yield { type: 'end', stop_reason: stopReason, usage };
  }

  private translate(err: unknown): unknown {
    if (err instanceof Anthropic.APIUserAbortError) return err;
    if (err instanceof Anthropic.APIConnectionTimeoutError) {
      return new ProviderError('timeout', `${this.name}: request timed out`, { cause: err });
    }
    if (err instanceof Anthropic.APIConnectionError) {
      return new ProviderError('retryable', `${this.name}: connection failed`, { cause: err });
    }
    if (err instanceof Anthropic.APIError && typeof err.status === 'number') {
      return errorFromStatus(
        this.name,
        err.status,
        err.message,
        (err.headers as Headers | undefined)?.get('retry-after'),
        this.now(),
      );
    }
    return err;
  }
}

function mapStopReason(reason: string | null): StopReason {
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'stop';
  if (reason === 'max_tokens') return 'length';
  return 'other';
}

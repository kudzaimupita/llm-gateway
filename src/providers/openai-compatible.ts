import type { Completion, ProviderEvent, StopReason, Usage } from '../types.ts';
import { ProviderError, errorFromStatus, type Provider, type ProviderRequest } from './provider.ts';

export interface OpenAICompatibleOptions {
  /** For example http://127.0.0.1:8000/v1 for vLLM or http://127.0.0.1:11434/v1 for Ollama. */
  baseURL: string;
  apiKey?: string | undefined;
  /** Newer hosted APIs want max_completion_tokens; most self-hosted servers want max_tokens. */
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  fetch?: typeof fetch;
  now?: () => number;
}

interface ChatCompletion {
  choices?: { message?: { content?: string | null }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

interface ChatChunk {
  choices?: { delta?: { content?: string | null }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
}

/** Servers that speak the Chat Completions wire format: vLLM, Ollama, llama.cpp and others. */
export class OpenAICompatibleProvider implements Provider {
  readonly name: string;
  private readonly options: OpenAICompatibleOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(name: string, options: OpenAICompatibleOptions) {
    this.name = name;
    this.options = options;
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private body(model: string, request: ProviderRequest, stream: boolean): string {
    const messages = [
      ...(request.system ? [{ role: 'system', content: request.system }] : []),
      ...request.messages,
    ];
    return JSON.stringify({
      model,
      messages,
      [this.options.maxTokensField ?? 'max_tokens']: request.max_tokens,
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    });
  }

  private async post(body: string, signal: AbortSignal): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(
        `${this.options.baseURL.replace(/\/$/, '')}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
          },
          body,
          signal,
        },
      );
    } catch (err) {
      if (signal.aborted) throw err;
      throw new ProviderError('retryable', `${this.name}: connection failed`, { cause: err });
    }
    if (!response.ok) {
      const text = (await response.text().catch(() => '')).slice(0, 200);
      throw errorFromStatus(
        this.name,
        response.status,
        text,
        response.headers.get('retry-after'),
        this.now(),
      );
    }
    return response;
  }

  async complete(
    model: string,
    request: ProviderRequest,
    signal: AbortSignal,
  ): Promise<Completion> {
    const response = await this.post(this.body(model, request, false), signal);
    const data = (await response.json()) as ChatCompletion;
    const choice = data.choices?.[0];
    return {
      content: choice?.message?.content ?? '',
      stop_reason: mapFinishReason(choice?.finish_reason),
      usage: {
        input_tokens: data.usage?.prompt_tokens ?? 0,
        output_tokens: data.usage?.completion_tokens ?? 0,
      },
    };
  }

  async *stream(
    model: string,
    request: ProviderRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    const response = await this.post(this.body(model, request, true), signal);
    if (!response.body) throw new ProviderError('retryable', `${this.name}: empty stream`);
    const usage: Usage = { input_tokens: 0, output_tokens: 0 };
    let stopReason: StopReason = 'other';
    for await (const data of sseData(response.body)) {
      if (data === '[DONE]') break;
      const chunk = JSON.parse(data) as ChatChunk;
      const choice = chunk.choices?.[0];
      const text = choice?.delta?.content;
      if (text) yield { type: 'delta', text };
      if (choice?.finish_reason) stopReason = mapFinishReason(choice.finish_reason);
      if (chunk.usage) {
        usage.input_tokens = chunk.usage.prompt_tokens ?? usage.input_tokens;
        usage.output_tokens = chunk.usage.completion_tokens ?? usage.output_tokens;
      }
    }
    yield { type: 'end', stop_reason: stopReason, usage };
  }
}

/** The ``data:`` payloads of a server-sent event stream. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary: number;
    while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '');
      const lines = raw.split(/\r?\n/).filter((line) => line.startsWith('data:'));
      if (lines.length) yield lines.map((line) => line.slice(5).replace(/^ /, '')).join('\n');
    }
  }
}

function mapFinishReason(reason: string | null | undefined): StopReason {
  if (reason === 'stop') return 'stop';
  if (reason === 'length') return 'length';
  return 'other';
}

/** The gateway's own request and response shapes, independent of any provider. */

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  /** Route alias from the config, for example "fast" or "smart". */
  model: string;
  messages: ChatMessage[];
  system?: string;
  max_tokens: number;
  stream?: boolean;
  /** Override the route's cache setting for this request. */
  cache?: boolean;
}

export type StopReason = 'stop' | 'length' | 'other';

export interface Usage {
  input_tokens: number;
  output_tokens: number;
}

/** What a provider returns for one completed call. */
export interface Completion {
  content: string;
  stop_reason: StopReason;
  usage: Usage;
}

/** Events a provider yields while streaming. */
export type ProviderEvent =
  { type: 'delta'; text: string } | { type: 'end'; stop_reason: StopReason; usage: Usage };

export type AttemptOutcome =
  'ok' | 'retryable_error' | 'target_error' | 'request_error' | 'timeout' | 'breaker_open';

export interface Attempt {
  target: string;
  outcome: AttemptOutcome;
  status?: number;
  ms: number;
}

export interface ChatResponse extends Completion {
  id: string;
  model: string;
  provider: string;
  provider_model: string;
  cost_usd: number;
  cached: boolean;
  attempts: Attempt[];
}

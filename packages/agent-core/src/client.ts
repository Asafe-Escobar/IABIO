import type Anthropic from '@anthropic-ai/sdk';

/**
 * The slice of the Anthropic SDK client the agent uses. Production passes `new Anthropic()`;
 * tests pass a fake with recorded responses (never the real API).
 */
export interface ClaudeClient {
  messages: {
    create(body: Anthropic.MessageCreateParamsNonStreaming, options?: Anthropic.RequestOptions): PromiseLike<Anthropic.Message>;
  };
  beta: {
    messages: {
      create(
        body: Anthropic.Beta.MessageCreateParamsNonStreaming,
        options?: Anthropic.RequestOptions,
      ): PromiseLike<Anthropic.Beta.BetaMessage>;
    };
  };
}

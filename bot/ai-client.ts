import { redactSensitiveText } from './config';

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

const MODEL_ENDPOINT = 'https://modeldock.ai.studio/api/v1/chat/completions';
const COMPLETIONS_ENDPOINT = 'https://modeldock.ai.studio/api/v1/completions';
const API_KEY = process.env.MODEL_DOCK_API_KEY || 'md-live-local2026';
const DEFAULT_MODEL =
  process.env.MODEL_DOCK_MODEL?.trim() || 'smollm2-360m-instruct-onnx';

export async function queryModelDockChat(params: {
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  model?: string;
}): Promise<string> {
  try {
    const res = await fetch(MODEL_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({
        model: params.model || DEFAULT_MODEL,
        stream: false,
        messages: params.messages,
        max_tokens: params.maxTokens || 250,
        temperature: params.temperature ?? 0.5,
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      throw new Error(`AI service returned status ${res.status}`);
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string }; text?: string }>;
      output?: string;
    };

    const replyContent =
      data.choices?.[0]?.message?.content ||
      data.choices?.[0]?.text ||
      data.output ||
      'No response generated.';

    return replyContent;
  } catch (error) {
    const msg = redactSensitiveText(
      error instanceof Error ? error.message : 'AI completion failed',
    );
    throw new Error(`AI Assistant Error: ${msg}`);
  }
}

export async function queryModelDockCompletions(params: {
  prompt: string;
  maxTokens?: number;
  temperature?: number;
  model?: string;
}): Promise<string> {
  try {
    const res = await fetch(COMPLETIONS_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({
        model: params.model || DEFAULT_MODEL,
        prompt: params.prompt,
        max_tokens: params.maxTokens || 120,
        temperature: params.temperature ?? 0,
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      throw new Error(`AI completions service returned status ${res.status}`);
    }

    const data = (await res.json()) as {
      choices?: Array<{ text?: string }>;
      output?: string;
    };

    return data.choices?.[0]?.text || data.output || 'No text generated.';
  } catch (error) {
    const msg = redactSensitiveText(
      error instanceof Error ? error.message : 'AI completion failed',
    );
    throw new Error(`AI Assistant Error: ${msg}`);
  }
}

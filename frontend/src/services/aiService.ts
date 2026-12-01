import { apiFetch } from './apiClient';

/**
 * AI text generation goes through the backend (Phase A-9): the provider key stays on the server
 * (ai.config), calls are permission-checked, logged and use the configured provider failover.
 * The browser never holds an AI API key (VITE_AI_API_KEY is no longer used).
 */
export const generateDynamicMessage = async (
    contactName: string,
    context: string,
    config: { tone: string; language: string }
): Promise<string> => {
    const prompt = `A personalized WhatsApp message for ${contactName}. Purpose: ${context}. ` +
        `Tone: ${config.tone}. Language: ${config.language}. Keep it concise and engaging; ` +
        `no subject line or formal email headers, just the message body.`;
    try {
        const res = await apiFetch('/api/ai/generate', {
            method: 'POST',
            body: JSON.stringify({ prompt, category: 'Personal message', useSpintax: false }),
        });
        const data = await res.json();
        if (res.ok && data.success && typeof data.content === 'string') return data.content.trim();
        return data.error ? `Could not generate a message: ${data.error}` : 'Failed to generate message.';
    } catch (error) {
        console.error('AI generation error:', error);
        return 'Error generating message. Please try again.';
    }
};

/** Safe metadata shared by the settings page and composer. */
export const inferenceProviders: Record<string, { label: string; usageUrl?: string; instructions?: string }> = {
  "openai-compatible": { label: "OpenAI-compatible endpoint (including Ollama)" },
  chatgpt: { label: "ChatGPT", usageUrl: "https://chatgpt.com/settings/usage", instructions: "chatgpt-inference.md" },
  "claude-code": { label: "Claude Code", usageUrl: "https://claude.ai/settings/usage", instructions: "claude-inference.md" },
};

import type { MemoryContext } from "@workspace/api-zod";

export async function generateGeneralReply(
  message: string,
  memory: MemoryContext,
): Promise<string | undefined> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return undefined;

  const recentContext = memory.recentMessages
    .slice(-6)
    .map((item) => `${item.role === "user" ? "Użytkownik" : "Agent"}: ${item.content}`)
    .join("\n");
  const system =
    "Jesteś prywatnym agentem AI użytkownika. Odpowiadaj po polsku, konkretnie i życzliwie. " +
    "Nie twierdź, że pamiętasz informacje, których nie ma w przekazanym kontekście. " +
    "Nie ujawniaj ani nie proś o pełną historię pamięci.";
  const response = await fetch(
    `${process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1"}/chat/completions`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL ?? "gpt-5.4-mini",
        max_completion_tokens: 700,
        messages: [
          { role: "system", content: system },
          ...(recentContext ? [{ role: "user", content: `Kontekst lokalny:\n${recentContext}` }] : []),
          { role: "user", content: message },
        ],
      }),
    },
  );
  if (!response.ok) throw new Error(`OpenAI request failed with ${response.status}`);
  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return payload.choices?.[0]?.message?.content?.trim() || undefined;
}
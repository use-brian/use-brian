export function responseText(response: { content: Array<{ type: string; text?: string }> }): string {
  return response.content.map((block) => block.type === 'text' ? block.text ?? '' : '').join('').trim()
}

export function parseJsonObject(raw: string): unknown {
  const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/g, '').trim()
  const match = cleaned.match(/\{[\s\S]*\}/)
  if (!match) throw new Error('Office model response did not contain JSON')
  return JSON.parse(match[0])
}

/** Append brand voice after the format and factual rules of the generation prompt. */
export function withBrandVoice(systemPrompt: string, brandVoice?: string | null): string {
  const fragment = brandVoice?.trim()
  return fragment ? `${systemPrompt}\n\n${fragment}` : systemPrompt
}

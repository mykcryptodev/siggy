// Curated AIIQ >=110 IQ and reliability, then rank by live prompt + completion cost.
const candidates = ['gemini-3-flash-preview', 'gpt-5.4-mini', 'gpt-5.4', 'claude-sonnet-4.6'];
type Model = {
  id: string;
  pricing: { prompt: string; completion: string };
  architecture: { output_modalities: string[] };
  context_length: number;
};
export async function route(key: string, chars: number, complex = false) {
  try {
    const res = await fetch('https://api.surplusintelligence.ai/v1/models', {
      headers: { Authorization: 'Bearer ' + key },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw Error();
    const { data } = (await res.json()) as { data: Model[] };
    return data
      .filter(
        (m) =>
          candidates.includes(m.id) &&
          (!complex || ['gpt-5.4', 'claude-sonnet-4.6'].includes(m.id)) &&
          m.architecture?.output_modalities?.includes('text') &&
          m.context_length >= 16000 &&
          Number(m.pricing?.prompt) > 0 &&
          Number(m.pricing?.completion) > 0,
      )
      .map((m) => ({
        id: m.id,
        cost: Number(m.pricing.prompt) * (chars / 3 + 500) + Number(m.pricing.completion) * 900,
      }))
      .filter((m) => m.cost < 0.05)
      .sort((a, b) => a.cost - b.cost)
      .map((m) => m.id);
  } catch {
    return [complex ? 'gpt-5.4' : 'gpt-5.4-mini'];
  }
}

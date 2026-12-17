import { rows } from '../db/pg';
import { Problem } from './auth';

export type CoachModel = {
  id: string;
  provider: 'anthropic' | 'gemini';
  company: string;
  label: string;
  configured: boolean;
};

function catalogue(): CoachModel[] {
  const models: CoachModel[] = [];
  function add(provider: CoachModel['provider'], ids: string[]) {
    const anthropic = provider === 'anthropic';
    const prefix = anthropic ? 'claude' : 'gemini';
    const configured = Boolean(
      (anthropic ? process.env.ANTHROPIC_API_KEY : process.env.GEMINI_API_KEY)?.trim(),
    );
    for (const id of new Set(ids)) {
      if (!id.startsWith(prefix + '-') || !/^[a-zA-Z0-9.-]{1,100}$/.test(id)) continue;
      models.push({
        id,
        provider,
        configured,
        company: anthropic ? 'Anthropic' : 'Google',
        label: anthropic ? 'Claude' : 'Gemini',
      });
    }
  }
  add('anthropic', [
    process.env.ANTHROPIC_MODEL || '',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
    'claude-opus-5-5',
  ]);
  add('gemini', [process.env.GEMINI_MODEL || '', 'gemini-3.8-flash', 'gemini-3.6-flash']);
  return models;
}

export async function coachSettings() {
  const models = catalogue();
  const [saved] = await rows<{ active_model: string }>(
    'SELECT active_model FROM coach_settings WHERE singleton',
  );
  const selected = saved?.active_model ?? models.find((m) => m.configured)?.id ?? 'local';
  // Losing credentials must never silently redirect questions to a different company.
  const active = models.find((m) => m.id === selected && m.configured);
  return { models, selected, active };
}

export async function selectModel(id: unknown) {
  if (id !== 'local' && !catalogue().some((m) => m.id === id && m.configured)) {
    throw new Problem('Select an available model or local guidance.');
  }
  await rows(
    `INSERT INTO coach_settings(active_model) VALUES($1)
    ON CONFLICT(singleton) DO UPDATE SET active_model=excluded.active_model`,
    [id],
  );
}

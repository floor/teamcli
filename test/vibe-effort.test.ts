import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { Seat } from '../src/file/types.ts';
import { observedEffort } from '../src/labels/observe.ts';
import { shippedEnv, vibeEffortEnv } from '../src/launchers/shipped.ts';
import { shippedRecipe } from '../src/swap/preset.ts';

const VIBE_IDLE_FRAME = readFileSync(new URL('./fixtures/vibe/3.1.4/idle.txt', import.meta.url), 'utf8');

describe('vibe per-seat effort via VIBE_MODELS', () => {
  const baseSeat = {
    name: 'worker',
    role: 'builder',
    cli: 'vibe',
    vendor: 'mistral',
    model: 'Mistral Large',
    version: '4',
    display: 'Mistral Large 4',
    launch: 'vibe',
    launcher: 'vibe',
    cwd: '.',
    mode: 'shared',
    label: 'worker',
  } as unknown as Seat;

  test('swap with --effort high sets effort on recipe and emits VIBE_MODELS with thinking = "high" without touching any owner config', () => {
    const recipe = shippedRecipe('vibe', { effort: 'high' }, baseSeat);
    expect('why' in recipe).toBe(false);
    if ('why' in recipe) return;
    expect(recipe.effort).toBe('high');
    expect(recipe.cli).toBe('vibe');

    const env = shippedEnv('vibe', { role: 'builder', model: recipe.model, version: recipe.version, effort: recipe.effort });
    const modelsWord = env.find((w) => w.startsWith('VIBE_MODELS='));
    expect(modelsWord).toBeDefined();
    expect(modelsWord).toBe(
      `VIBE_MODELS='{"mistral-large-4-0":{"name":"mistral-large-4-0","provider":"mistral","alias":"mistral-large-4-0","thinking":"high"}}'`,
    );
    // Never redirects VIBE_HOME or touches owner config/credentials
    expect(env.some((w) => w.startsWith('VIBE_HOME='))).toBe(false);
    expect(env.join(' ')).not.toMatch(/API_KEY|TOKEN|SECRET/);

    // Mistral Medium 3.5 maps to mistral-medium-3.5 / mistral-vibe-cli-latest
    expect(vibeEffortEnv('Mistral Medium', '3.5', 'off')).toBe(
      `VIBE_MODELS='{"mistral-medium-3.5":{"name":"mistral-vibe-cli-latest","provider":"mistral","alias":"mistral-medium-3.5","thinking":"off"}}'`,
    );
  });

  test('missing per-seat route (unmapped model) or invalid effort refuses with clear reason', () => {
    const unmapped = shippedRecipe('vibe', { model: 'Mistral Tiny', version: '1', effort: 'high' }, baseSeat);
    expect('why' in unmapped).toBe(true);
    if ('why' in unmapped) {
      expect(unmapped.why).toContain('vibe sets thinking only in its config; no per-seat config route');
    }

    const invalid = shippedRecipe('vibe', { effort: 'turbo' }, baseSeat);
    expect('why' in invalid).toBe(true);
    if ('why' in invalid) {
      expect(invalid.why).toContain('off, low, medium, high, xhigh, max');
    }
  });

  test('observedEffort reads running thinking level from Vibe 3.1.4 opening rule', () => {
    expect(observedEffort('vibe', VIBE_IDLE_FRAME)).toBe('high');
    expect(observedEffort('vibe', '──── Mistral Large 4[medium] · auto approve ─\n> \n')).toBe('medium');
    expect(observedEffort('vibe', '──── Mistral Medium 3.5[off] · smart approve ─\n> \n')).toBe('off');
    expect(observedEffort('vibe', '──── Mistral Large 4 · smart approve ─\n> \n')).toBeUndefined();
  });
});

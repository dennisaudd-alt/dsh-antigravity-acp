import { describe, expect, it } from 'vitest';
import type { NewSessionResponse } from '@agentclientprotocol/sdk';
import { thoughtLevelFor } from '../src/models.js';

const session = (values: string[] = ['low', 'medium', 'high', 'xhigh']): NewSessionResponse =>
  ({
    sessionId: 's1',
    configOptions: [
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: values.map((value) => ({ value, name: value })),
      },
    ],
  }) as NewSessionResponse;

// DSH's effort picker is declared for every model, but the server selects the thinking
// tier through the separate thought_level option when the model ID has no tier suffix.
describe('mapping DSH reasoning effort to the server thought_level option', () => {
  it('maps DSH efforts onto the server levels', () => {
    expect(thoughtLevelFor('claude-sonnet-5-5', 'low', session())?.value).toBe('low');
    expect(thoughtLevelFor('claude-sonnet-5-5', 'medium', session())?.value).toBe('medium');
    expect(thoughtLevelFor('claude-sonnet-5-5', 'high', session())?.value).toBe('high');
    expect(thoughtLevelFor('claude-sonnet-5-5', 'max', session())?.value).toBe('xhigh');
    expect(thoughtLevelFor('claude-sonnet-5-5', 'off', session())?.value).toBe('low');
  });
  it('returns the option id so the caller can send it', () => {
    expect(thoughtLevelFor('gemini-4-neon', 'medium', session())).toEqual({
      configId: 'thought_level',
      value: 'medium',
    });
  });
  it('does nothing without an effort, without the option, or for an unsupported level', () => {
    expect(thoughtLevelFor('claude-sonnet-5-5', undefined, session())).toBeUndefined();
    expect(
      thoughtLevelFor('claude-sonnet-5-5', 'high', { sessionId: 's1' } as NewSessionResponse),
    ).toBeUndefined();
    expect(thoughtLevelFor('claude-sonnet-5-5', 'max', session(['low', 'high']))).toBeUndefined();
  });
  it('leaves models whose ID already carries a tier suffix alone', () => {
    expect(thoughtLevelFor('claude-sonnet-5-5-low', 'high', session())).toBeUndefined();
    expect(thoughtLevelFor('gemini-3.8-flash-medium', 'high', session())).toBeUndefined();
  });
});

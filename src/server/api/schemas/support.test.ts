import { describe, expect, test } from 'bun:test';
import { CreateSupportSchema } from './support';

const base = { slug: 'artiste', amount: 500_000 };

describe('CreateSupportSchema amount limit', () => {
  test('accepts 500,000 FCFA', () => {
    expect(CreateSupportSchema.safeParse(base).success).toBe(true);
  });

  test('rejects more than 500,000 FCFA', () => {
    expect(
      CreateSupportSchema.safeParse({ ...base, amount: 500_001 }).success
    ).toBe(false);
  });
});

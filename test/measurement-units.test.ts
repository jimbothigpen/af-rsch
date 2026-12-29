import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  normalizeMeasurementUnits,
  withMeasurementUnits,
} from '../src/lib/config/measurementUnits';
import { getWriterPrompt } from '../src/lib/prompts/search/writer';

test('measurement units default to auto and preserve custom instructions', () => {
  for (const value of [undefined, null, '', 'invalid', 'auto']) {
    assert.equal(normalizeMeasurementUnits(value), 'auto');
  }
  assert.equal(normalizeMeasurementUnits('imperial'), 'imperial');
  assert.equal(normalizeMeasurementUnits('metric'), 'metric');
  assert.match(
    withMeasurementUnits(),
    /match the user's query units.*convert tool outputs/,
  );
  assert.match(withMeasurementUnits(null), /kg\/lb, °C\/°F/);
  const result = withMeasurementUnits('Be concise.', 'auto');
  assert.equal(result.split('\n').length, 2);
  assert.ok(result.startsWith('Be concise.\n'));
});

test('imperial and metric directives convert tool outputs and remain idempotent', () => {
  for (const units of ['imperial', 'metric'] as const) {
    const result = withMeasurementUnits('Custom behavior', units);
    assert.match(
      result,
      units === 'imperial'
        ? /US imperial units \(lb, mi, ft, °F\).*convert metric tool outputs/
        : /metric units \(kg, km, m, °C\).*convert imperial tool outputs/,
    );
    assert.equal(withMeasurementUnits(result), result);
    assert.equal(withMeasurementUnits(result, units), result);
    const replaced = withMeasurementUnits(result, 'auto');
    assert.equal(replaced.match(/Measurement units:/g)?.length, 1);
    assert.match(replaced, /match the user's query units/);
  }
});

test('shared writer normalization carries units into fast, skipped-search and deep prompts', () => {
  for (const mode of ['fast', 'deep'] as const) {
    for (const skip of [false, true]) {
      const instructions = withMeasurementUnits(
        'Use short paragraphs.',
        'imperial',
      );
      const prompt = getWriterPrompt('Evidence', instructions, mode, skip);
      assert.ok(prompt.includes(instructions));
      assert.equal(prompt.match(/Measurement units:/g)?.length, 1);
      assert.match(
        getWriterPrompt('', '', mode, skip),
        /match the user's query units/,
      );
    }
  }
});

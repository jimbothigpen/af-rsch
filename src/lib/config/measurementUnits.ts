export type MeasurementUnits = 'auto' | 'imperial' | 'metric';

const directives: Record<MeasurementUnits, string> = {
  auto: "Measurement units: match the user's query units consistently; convert tool outputs (kg/lb, °C/°F, distances) to match those units.",
  imperial:
    'Measurement units: always present measurements consistently in US imperial units (lb, mi, ft, °F); convert metric tool outputs, including kg, accordingly.',
  metric:
    'Measurement units: always present measurements consistently in metric units (kg, km, m, °C); convert imperial tool outputs accordingly.',
};

const directiveLines = Object.values(directives);

export function normalizeMeasurementUnits(value: unknown): MeasurementUnits {
  return value === 'imperial' || value === 'metric' ? value : 'auto';
}

export function withMeasurementUnits(
  systemInstructions?: string | null,
  units?: MeasurementUnits,
): string {
  const instructions = systemInstructions?.trim() || '';
  const lines = instructions.split('\n');

  if (units === undefined) {
    return lines.some((line) => directiveLines.includes(line))
      ? instructions
      : [instructions, directives.auto].filter(Boolean).join('\n');
  }

  const custom = lines
    .filter((line) => !directiveLines.includes(line))
    .join('\n')
    .trim();
  return [custom, directives[normalizeMeasurementUnits(units)]]
    .filter(Boolean)
    .join('\n');
}

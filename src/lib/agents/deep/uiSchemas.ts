import z from 'zod';
import { repairJson } from '@toolsycc/json-repair';
import type {
  ArtifactBlockData,
  ChartBlockData,
  ComparisonTableBlockData,
  DiagramBlockData,
  RichUIBlockData,
} from '@/lib/types';

export const comparisonTableSchema = z.object({
  kind: z.literal('comparison_table'),
  title: z.string().min(1).max(200),
  subtitle: z.string().max(300).optional(),
  columns: z
    .array(
      z.object({
        key: z.string().min(1).max(80),
        label: z.string().min(1).max(120),
        align: z.enum(['left', 'center', 'right']).optional(),
      }),
    )
    .min(2)
    .max(12),
  rows: z
    .array(
      z.record(
        z.string(),
        z.union([z.string(), z.number(), z.boolean(), z.null()]),
      ),
    )
    .min(1)
    .max(50),
  highlightColumn: z.string().optional(),
  footnote: z.string().max(500).optional(),
});

export const chartBlockSchema = z.object({
  kind: z.literal('chart'),
  title: z.string().min(1).max(200),
  subtitle: z.string().max(300).optional(),
  chartType: z.enum(['bar', 'horizontal_bar', 'line']).default('bar'),
  xLabel: z.string().max(80).optional(),
  yLabel: z.string().max(80).optional(),
  unit: z.string().max(32).optional(),
  series: z
    .array(
      z.object({
        name: z.string().min(1).max(80),
        color: z.string().max(32).optional(),
        points: z
          .array(
            z.object({
              label: z.string().min(1).max(100),
              value: z.number().finite(),
            }),
          )
          .min(1)
          .max(30),
      }),
    )
    .min(1)
    .max(6),
});

export const diagramBlockSchema = z.object({
  kind: z.literal('diagram'),
  title: z.string().min(1).max(200),
  subtitle: z.string().max(300).optional(),
  diagramType: z
    .enum(['flowchart', 'sequence', 'architecture', 'state', 'er', 'other'])
    .optional(),
  code: z.string().min(5).max(12000),
});

export const artifactBlockSchema = z.object({
  kind: z.literal('artifact'),
  title: z.string().min(1).max(200),
  artifactType: z.enum(['markdown', 'code', 'json', 'brief']).default('brief'),
  language: z.string().max(40).optional(),
  content: z.string().min(1).max(50000),
  filename: z.string().max(120).optional(),
});

export const richUIBlockSchema = z.discriminatedUnion('kind', [
  comparisonTableSchema,
  chartBlockSchema,
  diagramBlockSchema,
  artifactBlockSchema,
]);

export function validateRichUIBlock(
  raw: unknown,
): { ok: true; data: RichUIBlockData } | { ok: false; error: string } {
  const parsed = richUIBlockSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues
        .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
        .join('; '),
    };
  }
  return {
    ok: true,
    data: parsed.data as
      | ComparisonTableBlockData
      | ChartBlockData
      | DiagramBlockData
      | ArtifactBlockData,
  };
}

/**
 * Extracts validated ```af-ui ... ``` fenced JSON blocks from Writer output and returns
 * the cleaned markdown text plus structured RichUIBlockData items.
 * Invalid or malformed blocks are left untouched as plain code or safely skipped.
 */
export function extractRichUIBlocksFromMarkdown(markdown: string): {
  cleanedText: string;
  uiBlocks: RichUIBlockData[];
} {
  if (!markdown || !markdown.includes('```af-ui')) {
    return { cleanedText: markdown, uiBlocks: [] };
  }

  const uiBlocks: RichUIBlockData[] = [];
  const fenceRegex = /```af-ui\s*\n([\s\S]*?)```/gi;

  const cleanedText = markdown
    .replace(fenceRegex, (fullMatch, rawBody: string) => {
      const trimmed = (rawBody || '').trim();
      if (!trimmed) return '';
      try {
        let parsedObj: unknown;
        try {
          parsedObj = JSON.parse(trimmed);
        } catch {
          const repaired = repairJson(trimmed);
          parsedObj =
            typeof repaired === 'string' ? JSON.parse(repaired) : repaired;
        }
        const validated = validateRichUIBlock(parsedObj);
        if (validated.ok) {
          uiBlocks.push(validated.data);
          return '';
        }
        return fullMatch;
      } catch {
        return fullMatch;
      }
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleanedText, uiBlocks };
}

/**
 * Extracts validated ```af-ui ... ``` blocks and replaces each inline with a
 * `<uiblock id="..."></uiblock>` placeholder so the UI renders visuals in their
 * exact narrative position while persisting structured UIBlocks in response_blocks.
 */
export function extractRichUIBlocksWithPlaceholders(
  markdown: string,
  idFactory: () => string = () =>
    `ui_${Math.random().toString(36).slice(2, 10)}`,
): {
  cleanedText: string;
  blocks: { id: string; data: RichUIBlockData }[];
} {
  if (!markdown || !markdown.includes('```af-ui')) {
    return { cleanedText: markdown, blocks: [] };
  }

  const blocks: { id: string; data: RichUIBlockData }[] = [];
  const fenceRegex = /```af-ui\s*\n([\s\S]*?)```/gi;

  const cleanedText = markdown
    .replace(fenceRegex, (fullMatch, rawBody: string) => {
      const trimmed = (rawBody || '').trim();
      if (!trimmed) return '';
      try {
        let parsedObj: unknown;
        try {
          parsedObj = JSON.parse(trimmed);
        } catch {
          const repaired = repairJson(trimmed);
          parsedObj =
            typeof repaired === 'string' ? JSON.parse(repaired) : repaired;
        }
        const validated = validateRichUIBlock(parsedObj);
        if (validated.ok) {
          const id = idFactory();
          blocks.push({ id, data: validated.data });
          return `\n\n<uiblock id="${id}"></uiblock>\n\n`;
        }
        return fullMatch;
      } catch {
        return fullMatch;
      }
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleanedText, blocks };
}

export const WRITER_GENERATIVE_UI_GUIDANCE = `
### Optional Generative UI Blocks
When a structured visual meaningfully improves clarity (e.g., comparing 3+ options/specs, presenting quantitative benchmarks, illustrating an architecture/workflow, or providing a downloadable brief/config/code artifact), you MAY emit one or more fenced \`\`\`af-ui JSON blocks anywhere in your response. Keep JSON strictly valid (no trailing commas or comments) and ONLY use when genuinely helpful — skip on simple factual answers:

1. Comparison matrix (\`comparison_table\`):
\`\`\`af-ui
{"kind":"comparison_table","title":"...","columns":[{"key":"item","label":"Item"},{"key":"metric","label":"Metric","align":"right"}],"rows":[{"item":"A","metric":"120 tok/s [1]"}]}
\`\`\`
2. Numeric chart (\`chart\` — \`chartType\`: \`"bar"\` | \`"horizontal_bar"\` | \`"line"\`):
\`\`\`af-ui
{"kind":"chart","title":"...","chartType":"horizontal_bar","unit":"tok/s","series":[{"name":"Throughput","points":[{"label":"Option A","value":120},{"label":"Option B","value":95}]}]}
\`\`\`
3. Mermaid diagram (\`diagram\` — quote node labels containing parentheses/brackets):
\`\`\`af-ui
{"kind":"diagram","title":"...","diagramType":"flowchart","code":"flowchart LR\\n  A[\\"Client\\"] --> B[\\"Gateway\\"]"}
\`\`\`
4. Downloadable structured artifact (\`artifact\` — \`artifactType\`: \`"brief"\` | \`"markdown"\` | \`"code"\` | \`"json"\`):
\`\`\`af-ui
{"kind":"artifact","title":"...","artifactType":"brief","filename":"summary.md","content":"..."}
\`\`\`
`.trim();

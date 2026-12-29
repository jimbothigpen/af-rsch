import type {
  ResearchPlanBlockData,
  RichUIBlockData,
  SubagentBoardBlockData,
} from '../types';
import type { WebLookupOutput } from '../search/webLookup';

/**
 * A2UI v0.8 protocol identifiers (Agent-to-User Interface declarative JSONL spec).
 * Surfaces ride over both AG-UI (`CUSTOM` `a2ui.messages`) and A2A (`DataPart` with
 * `application/json+a2ui` + extension URI negotiation).
 */
export const A2UI_PROTOCOL_VERSION = '0.8';
export const A2UI_EXTENSION_URI = 'https://a2ui.org/a2a-extension/a2ui/v0.8';
export const A2UI_MIME_TYPE = 'application/json+a2ui';
export const A2UI_STANDARD_CATALOG_ID =
  'https://a2ui.org/specification/v0_8/standard_catalog_definition.json';

export interface A2UIComponentNode {
  id: string;
  weight?: number;
  component: Record<string, unknown>;
}

export interface A2UIDataEntry {
  key: string;
  valueString?: string;
  valueNumber?: number;
  valueBoolean?: boolean;
  valueMap?: A2UIDataEntry[];
}

export interface A2UISurfaceUpdateMessage {
  surfaceUpdate: {
    surfaceId: string;
    components: A2UIComponentNode[];
  };
}

export interface A2UIDataModelUpdateMessage {
  dataModelUpdate: {
    surfaceId: string;
    path?: string;
    contents: A2UIDataEntry[];
  };
}

export interface A2UIBeginRenderingMessage {
  beginRendering: {
    surfaceId: string;
    root: string;
    catalogId?: string;
  };
}

export interface A2UIDeleteSurfaceMessage {
  deleteSurface: {
    surfaceId: string;
  };
}

export type A2UIMessage =
  | A2UISurfaceUpdateMessage
  | A2UIDataModelUpdateMessage
  | A2UIBeginRenderingMessage
  | A2UIDeleteSurfaceMessage;

export interface A2UIUserAction {
  name: string;
  surfaceId: string;
  sourceComponentId?: string;
  context: Record<string, unknown>;
}

/**
 * Checks whether an HTTP request negotiated A2UI via `X-A2A-Extensions`,
 * `X-A2UI`, or explicit params/metadata flag.
 */
export function isA2UIRequested(
  req: Request,
  explicitFlag?: unknown,
): boolean {
  if (explicitFlag === true) return true;
  if (explicitFlag === false) return false;
  const extHeader = (req.headers.get('x-a2a-extensions') || '').toLowerCase();
  const a2uiHeader = (req.headers.get('x-a2ui') || '').toLowerCase();
  return (
    extHeader.includes('a2ui') ||
    a2uiHeader === '1' ||
    a2uiHeader === 'true' ||
    a2uiHeader.includes('0.8')
  );
}

/**
 * Parses an incoming A2UI `userAction` payload (e.g., from an A2A DataPart or
 * AG-UI client event) into a normalized action structure.
 */
export function parseA2UIUserAction(raw: unknown): A2UIUserAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const ua =
    obj.userAction && typeof obj.userAction === 'object'
      ? (obj.userAction as Record<string, unknown>)
      : typeof obj.name === 'string' && typeof obj.surfaceId === 'string'
        ? obj
        : null;
  if (!ua || typeof ua.name !== 'string' || !ua.name.trim()) return null;

  return {
    name: ua.name.trim(),
    surfaceId: typeof ua.surfaceId === 'string' ? ua.surfaceId : '',
    sourceComponentId:
      typeof ua.sourceComponentId === 'string'
        ? ua.sourceComponentId
        : undefined,
    context:
      ua.context && typeof ua.context === 'object'
        ? (ua.context as Record<string, unknown>)
        : {},
  };
}

function textNode(
  id: string,
  text: string,
  usageHint: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'caption' | 'body' = 'body',
): A2UIComponentNode {
  return {
    id,
    component: {
      Text: {
        text: { literalString: text },
        usageHint,
      },
    },
  };
}

function safeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'surface';
}

function stepGlyph(status: string): string {
  switch (status) {
    case 'completed':
      return '[done]';
    case 'running':
      return '[running]';
    case 'skipped':
      return '[skipped]';
    case 'failed':
      return '[failed]';
    default:
      return '[pending]';
  }
}

/**
 * Builds an A2UI v0.8 declarative surface for a Research Plan block,
 * including interactive Approve / Cancel buttons when `awaitingApproval` is true.
 */
export function planToA2UISurface(
  plan: ResearchPlanBlockData,
): { surfaceId: string; messages: A2UIMessage[] } {
  const surfaceId = `plan_${safeId(plan.jobId)}`;
  const components: A2UIComponentNode[] = [];
  const childIds: string[] = ['plan_title', 'plan_meta'];

  components.push(textNode('plan_title', plan.title || 'Research Plan', 'h2'));
  components.push(
    textNode(
      'plan_meta',
      `Effort: ${plan.effort} · Status: ${plan.status}`,
      'caption',
    ),
  );

  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  if (steps.length > 0) {
    components.push({ id: 'plan_div', component: { Divider: {} } });
    childIds.push('plan_div');
  }

  steps.forEach((step, idx) => {
    const rowId = `step_${idx}`;
    const label = `${stepGlyph(step.status)} ${step.title}${
      step.specialist ? ` (${step.specialist})` : ''
    }${step.note ? ` — ${step.note}` : ''}`;
    components.push(textNode(rowId, label, 'body'));
    childIds.push(rowId);
  });

  if (plan.awaitingApproval) {
    components.push({ id: 'plan_actions_div', component: { Divider: {} } });
    components.push(textNode('btn_approve_lbl', 'Approve Plan', 'body'));
    components.push({
      id: 'btn_approve',
      component: {
        Button: {
          child: 'btn_approve_lbl',
          primary: true,
          action: {
            name: 'approve_plan',
            context: [
              { key: 'jobId', value: { literalString: plan.jobId } },
              { key: 'approved', value: { literalBoolean: true } },
            ],
          },
        },
      },
    });
    components.push(textNode('btn_cancel_lbl', 'Cancel', 'body'));
    components.push({
      id: 'btn_cancel',
      component: {
        Button: {
          child: 'btn_cancel_lbl',
          primary: false,
          action: {
            name: 'cancel_plan',
            context: [
              { key: 'jobId', value: { literalString: plan.jobId } },
              { key: 'approved', value: { literalBoolean: false } },
            ],
          },
        },
      },
    });
    components.push({
      id: 'plan_actions',
      component: {
        Row: {
          children: { explicitList: ['btn_approve', 'btn_cancel'] },
          alignment: 'center',
        },
      },
    });
    childIds.push('plan_actions_div', 'plan_actions');
  }

  components.push({
    id: 'plan_col',
    component: {
      Column: {
        children: { explicitList: childIds },
        alignment: 'start',
      },
    },
  });
  components.push({
    id: 'root',
    component: { Card: { child: 'plan_col' } },
  });

  const messages: A2UIMessage[] = [
    { surfaceUpdate: { surfaceId, components } },
    {
      dataModelUpdate: {
        surfaceId,
        contents: [
          { key: 'jobId', valueString: plan.jobId },
          { key: 'status', valueString: plan.status },
          { key: 'effort', valueString: plan.effort },
          { key: 'awaitingApproval', valueBoolean: Boolean(plan.awaitingApproval) },
          { key: 'stepCount', valueNumber: steps.length },
        ],
      },
    },
    {
      beginRendering: {
        surfaceId,
        root: 'root',
        catalogId: A2UI_STANDARD_CATALOG_ID,
      },
    },
  ];

  return { surfaceId, messages };
}

/**
 * Builds an A2UI v0.8 surface for the live Subagent Activity Board.
 */
export function subagentBoardToA2UISurface(
  board: SubagentBoardBlockData,
): { surfaceId: string; messages: A2UIMessage[] } {
  const surfaceId = `subagents_${safeId(board.jobId)}`;
  const components: A2UIComponentNode[] = [];
  const subagents = Array.isArray(board.subagents) ? board.subagents : [];
  const completed = subagents.filter((s) => s.status === 'completed').length;

  const childIds: string[] = ['board_title', 'board_meta'];
  components.push(textNode('board_title', 'Research Subagents', 'h3'));
  components.push(
    textNode(
      'board_meta',
      `${completed}/${subagents.length} completed (max concurrency ${board.maxConcurrency})`,
      'caption',
    ),
  );

  subagents.forEach((sa, idx) => {
    const id = `sa_${idx}`;
    const line = `${stepGlyph(sa.status)} ${sa.specialist}: ${sa.goal} (${sa.stepsUsed}/${sa.maxSteps} steps, ${sa.pagesRead} pages)${
      sa.summary ? ` — ${sa.summary.slice(0, 140)}` : ''
    }${sa.error ? ` [error: ${sa.error}]` : ''}`;
    components.push(textNode(id, line, 'body'));
    childIds.push(id);
  });

  components.push({
    id: 'board_col',
    component: {
      Column: {
        children: { explicitList: childIds },
        alignment: 'start',
      },
    },
  });
  components.push({
    id: 'root',
    component: { Card: { child: 'board_col' } },
  });

  return {
    surfaceId,
    messages: [
      { surfaceUpdate: { surfaceId, components } },
      {
        dataModelUpdate: {
          surfaceId,
          contents: [
            { key: 'jobId', valueString: board.jobId },
            { key: 'total', valueNumber: subagents.length },
            { key: 'completed', valueNumber: completed },
          ],
        },
      },
      {
        beginRendering: {
          surfaceId,
          root: 'root',
          catalogId: A2UI_STANDARD_CATALOG_ID,
        },
      },
    ],
  };
}

/**
 * Translates any validated `af-rsch` Generative UI block (`comparison_table`,
 * `chart`, `diagram`, `artifact`) into a standard A2UI v0.8 declarative surface.
 */
export function richUIBlockToA2UISurface(
  blockId: string,
  data: RichUIBlockData,
): { surfaceId: string; messages: A2UIMessage[] } {
  const surfaceId = `ui_${safeId(blockId)}`;
  const components: A2UIComponentNode[] = [];
  const childIds: string[] = ['title'];
  const dataEntries: A2UIDataEntry[] = [
    { key: 'kind', valueString: data.kind },
    { key: 'title', valueString: data.title },
  ];

  components.push(textNode('title', data.title, 'h3'));

  if (data.kind === 'comparison_table') {
    if (data.subtitle) {
      components.push(textNode('subtitle', data.subtitle, 'caption'));
      childIds.push('subtitle');
    }
    const headerIds: string[] = [];
    data.columns.forEach((col, ci) => {
      const hid = `col_h_${ci}`;
      components.push(textNode(hid, col.label, 'h5'));
      headerIds.push(hid);
    });
    components.push({
      id: 'table_header',
      component: {
        Row: { children: { explicitList: headerIds }, distribution: 'spaceBetween' },
      },
    });
    components.push({ id: 'table_div', component: { Divider: {} } });
    childIds.push('table_header', 'table_div');

    data.rows.slice(0, 30).forEach((row, ri) => {
      const cellIds: string[] = [];
      data.columns.forEach((col, ci) => {
        const cid = `cell_${ri}_${ci}`;
        const rawVal = row[col.key];
        const strVal =
          rawVal === null || rawVal === undefined ? '—' : String(rawVal);
        components.push(textNode(cid, strVal, 'body'));
        cellIds.push(cid);
      });
      const rid = `row_${ri}`;
      components.push({
        id: rid,
        component: {
          Row: { children: { explicitList: cellIds }, distribution: 'spaceBetween' },
        },
      });
      childIds.push(rid);
    });

    if (data.footnote) {
      components.push(textNode('footnote', data.footnote, 'caption'));
      childIds.push('footnote');
    }
    dataEntries.push({
      key: 'tableJson',
      valueString: JSON.stringify({ columns: data.columns, rows: data.rows }),
    });
  } else if (data.kind === 'chart') {
    const meta = [data.chartType, data.unit ? `unit: ${data.unit}` : '']
      .filter(Boolean)
      .join(' · ');
    if (meta) {
      components.push(textNode('chart_meta', meta, 'caption'));
      childIds.push('chart_meta');
    }
    data.series.forEach((series, si) => {
      const sTitleId = `series_${si}`;
      components.push(textNode(sTitleId, series.name, 'h5'));
      childIds.push(sTitleId);
      series.points.forEach((pt, pi) => {
        const pid = `pt_${si}_${pi}`;
        components.push(
          textNode(
            pid,
            `${pt.label}: ${pt.value}${data.unit ? ` ${data.unit}` : ''}`,
            'body',
          ),
        );
        childIds.push(pid);
      });
    });
    dataEntries.push({
      key: 'chartJson',
      valueString: JSON.stringify({
        chartType: data.chartType,
        unit: data.unit,
        series: data.series,
      }),
    });
  } else if (data.kind === 'diagram') {
    if (data.subtitle) {
      components.push(textNode('subtitle', data.subtitle, 'caption'));
      childIds.push('subtitle');
    }
    components.push(
      textNode('mermaid_code', `\`\`\`mermaid\n${data.code}\n\`\`\``, 'body'),
    );
    childIds.push('mermaid_code');
    dataEntries.push({ key: 'mermaid', valueString: data.code });
  } else if (data.kind === 'artifact') {
    const meta = [data.artifactType, data.filename].filter(Boolean).join(' · ');
    if (meta) {
      components.push(textNode('art_meta', meta, 'caption'));
      childIds.push('art_meta');
    }
    components.push(textNode('art_body', data.content, 'body'));
    childIds.push('art_body');
    dataEntries.push({ key: 'content', valueString: data.content });
    if (data.filename) {
      dataEntries.push({ key: 'filename', valueString: data.filename });
    }
  }

  components.push({
    id: 'ui_col',
    component: {
      Column: {
        children: { explicitList: childIds },
        alignment: 'start',
      },
    },
  });
  components.push({
    id: 'root',
    component: { Card: { child: 'ui_col' } },
  });

  return {
    surfaceId,
    messages: [
      { surfaceUpdate: { surfaceId, components } },
      { dataModelUpdate: { surfaceId, contents: dataEntries } },
      {
        beginRendering: {
          surfaceId,
          root: 'root',
          catalogId: A2UI_STANDARD_CATALOG_ID,
        },
      },
    ],
  };
}

/**
 * Builds an A2UI v0.8 declarative surface for direct Google-like Web Search results.
 */
export function webLookupToA2UISurface(
  lookup: WebLookupOutput,
): { surfaceId: string; messages: A2UIMessage[] } {
  const surfaceId = `web_search_${safeId(lookup.query)}`;
  const components: A2UIComponentNode[] = [];
  const childIds: string[] = ['ws_title', 'ws_meta'];

  components.push(textNode('ws_title', `Web Search: ${lookup.query}`, 'h2'));
  components.push(
    textNode(
      'ws_meta',
      `${lookup.totalReturned} results · ${lookup.reranked ? 'reranked' : 'standard'} · ${(lookup.durationMs / 1000).toFixed(2)}s`,
      'caption',
    ),
  );

  if (lookup.overview) {
    components.push(textNode('ws_overview', lookup.overview, 'body'));
    childIds.push('ws_overview');
  }

  if (lookup.results.length > 0) {
    components.push({ id: 'ws_div', component: { Divider: {} } });
    childIds.push('ws_div');
  }

  lookup.results.forEach((item, idx) => {
    const titleId = `res_t_${idx}`;
    const bodyId = `res_b_${idx}`;
    const urlId = `res_u_${idx}`;
    const colId = `res_c_${idx}`;
    const cardId = `res_card_${idx}`;

    components.push(textNode(titleId, `${item.rank}. ${item.title}`, 'h4'));
    components.push(
      textNode(bodyId, item.summary || item.snippet || item.domain, 'body'),
    );
    components.push(textNode(urlId, item.url, 'caption'));
    components.push({
      id: colId,
      component: {
        Column: {
          children: { explicitList: [titleId, bodyId, urlId] },
          alignment: 'start',
        },
      },
    });
    components.push({
      id: cardId,
      component: { Card: { child: colId } },
    });
    childIds.push(cardId);
  });

  components.push({
    id: 'root',
    component: {
      Column: {
        children: { explicitList: childIds },
        alignment: 'start',
      },
    },
  });

  return {
    surfaceId,
    messages: [
      { surfaceUpdate: { surfaceId, components } },
      {
        dataModelUpdate: {
          surfaceId,
          contents: [
            { key: 'query', valueString: lookup.query },
            { key: 'totalReturned', valueNumber: lookup.totalReturned },
            { key: 'reranked', valueBoolean: lookup.reranked },
            ...(lookup.overview
              ? [{ key: 'overview', valueString: lookup.overview }]
              : []),
          ],
        },
      },
      {
        beginRendering: {
          surfaceId,
          root: 'root',
          catalogId: A2UI_STANDARD_CATALOG_ID,
        },
      },
    ],
  };
}

/** Serializes A2UI v0.8 messages as JSON Lines (JSONL). */
export function toA2UIJsonl(messages: A2UIMessage[]): string {
  return messages.map((m) => JSON.stringify(m)).join('\n');
}

/** Builds an A2A `DataPart` carrying A2UI v0.8 declarative messages. */
export function toA2ADataPart(surfaceId: string, messages: A2UIMessage[]) {
  return {
    kind: 'data' as const,
    mimeType: A2UI_MIME_TYPE,
    data: {
      version: A2UI_PROTOCOL_VERSION,
      surfaceId,
      messages,
    },
    metadata: {
      mimeType: A2UI_MIME_TYPE,
      extensionUri: A2UI_EXTENSION_URI,
      catalogId: A2UI_STANDARD_CATALOG_ID,
    },
  };
}

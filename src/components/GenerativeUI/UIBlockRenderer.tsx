'use client';

import React from 'react';
import type { UIBlock } from '@/lib/types';
import ResearchPlanCard from './ResearchPlanCard';
import SubagentBoard from './SubagentBoard';
import ComparisonTableBlock from './ComparisonTableBlock';
import ChartBlock from './ChartBlock';
import MermaidBlock from './MermaidBlock';
import ArtifactCard from './ArtifactCard';

export default function UIBlockRenderer({
  block,
  isLive,
}: {
  block: UIBlock;
  isLive?: boolean;
}) {
  if (!block?.data) return null;

  switch (block.data.kind) {
    case 'plan':
      return <ResearchPlanCard data={block.data} isLive={isLive} />;
    case 'subagent_board':
      return <SubagentBoard data={block.data} isLive={isLive} />;
    case 'comparison_table':
      return <ComparisonTableBlock data={block.data} />;
    case 'chart':
      return <ChartBlock data={block.data} />;
    case 'diagram':
      return <MermaidBlock data={block.data} />;
    case 'artifact':
      return <ArtifactCard data={block.data} />;
    default:
      return null;
  }
}

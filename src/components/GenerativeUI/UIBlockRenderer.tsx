'use client';

import React from 'react';
import type { UIBlock } from '@/lib/types';
import ResearchPlanCard from './ResearchPlanCard';
import SubagentBoard from './SubagentBoard';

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
    default:
      return null;
  }
}

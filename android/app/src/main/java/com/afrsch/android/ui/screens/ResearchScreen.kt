package com.afrsch.android.ui.screens

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.automirrored.outlined.VolumeUp
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Menu
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.Psychology
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.afrsch.android.data.EffortOption
import com.afrsch.android.data.ResearchTurn
import com.afrsch.android.ui.components.A2UISurfaceCard
import com.afrsch.android.ui.components.MarkdownAnswerView
import com.afrsch.android.ui.components.ResearchPlanCard
import com.afrsch.android.ui.components.ResearchStepsCard
import com.afrsch.android.ui.components.RichVisualBlockCard
import com.afrsch.android.ui.components.SubagentBoardCard
import com.afrsch.android.viewmodel.MainUiState
import com.afrsch.android.viewmodel.MainViewModel
import kotlinx.coroutines.delay

@Composable
fun ResearchScreen(
    state: MainUiState,
    viewModel: MainViewModel,
    onOpenDrawer: () -> Unit,
    onOpenUrl: (String) -> Unit,
    onToggleMic: () -> Unit,
) {
    var optionsExpanded by remember { mutableStateOf(false) }

    Column(modifier = Modifier.fillMaxSize()) {
        // Top header bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                IconButton(onClick = onOpenDrawer) {
                    Icon(Icons.Outlined.Menu, contentDescription = "Open menu")
                }
                Icon(
                    imageVector = Icons.Outlined.AutoAwesome,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                )
                Spacer(Modifier.size(4.dp))
                Column {
                    Text(
                        text = "af-rsch",
                        style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.SemiBold),
                    )
                    Text(
                        text = "AG-UI + A2UI Research",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            if (state.turns.isNotEmpty()) {
                OutlinedButton(
                    onClick = { viewModel.startNewThread() },
                    modifier = Modifier.padding(end = 8.dp),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                    shape = RoundedCornerShape(10.dp),
                ) {
                    Icon(Icons.Outlined.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.size(4.dp))
                    Text("New", style = MaterialTheme.typography.labelMedium)
                }
            }
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outline.copy(alpha = 0.5f))

        // Conversation / turns list
        LazyColumn(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            if (state.turns.isEmpty()) {
                item {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 48.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = "Research begins here.",
                            style = MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.SemiBold),
                        )
                        Text(
                            text = "Pick an effort tier below (Fast, Balanced, Quality, or Deep) and ask anything.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            } else {
                items(state.turns, key = { it.id }) { turn ->
                    ResearchTurnCard(
                        turn = turn,
                        isSpeaking = state.speakingId == turn.id,
                        isTtsLoading = state.ttsLoadingId == turn.id,
                        onToggleSpeak = { viewModel.toggleSpeak(turn.id, turn.answerText) },
                        onOpenUrl = onOpenUrl,
                        onA2UIAction = { action, ctx -> viewModel.handleA2UIAction(turn.id, action, ctx) },
                        onApproveInterrupt = { id, ok -> viewModel.resumePlanInterrupt(turn.id, id, ok) },
                    )
                }
            }
        }

        // Collapsible Effort + Thinking + Source + Options selector strip
        HorizontalDivider(color = MaterialTheme.colorScheme.outline.copy(alpha = 0.4f))
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            val sourceSummary = state.selectedSources.joinToString("+") { src ->
                when (src) {
                    "web" -> "Web"
                    "academic" -> "Acad"
                    "discussions" -> "Disc"
                    "research_kb" -> "KB"
                    else -> src
                }
            }
            val activeMcpCount = state.mcpServers.count {
                it.scope == "global_required" || state.selectedMcpServerIds.contains(it.id)
            }
            val optionsSummary = buildString {
                append(state.selectedEffort.label)
                append(" · Think: ")
                append(state.selectedThinkingLevel.label)
                append(" · ")
                append(sourceSummary)
                if (activeMcpCount > 0) append("+$activeMcpCount MCP")
                if (state.reviewPlanFirst) append(" · Review")
                if (state.disableTimeouts) append(" · No timeout")
            }

            Surface(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { optionsExpanded = !optionsExpanded },
                shape = RoundedCornerShape(10.dp),
                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Row(
                        modifier = Modifier.weight(1f),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Tune,
                            contentDescription = "Research options",
                            modifier = Modifier.size(15.dp),
                            tint = MaterialTheme.colorScheme.primary,
                        )
                        Text(
                            text = optionsSummary,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Icon(
                        imageVector = if (optionsExpanded) Icons.Outlined.ExpandMore else Icons.Outlined.ExpandLess,
                        contentDescription = if (optionsExpanded) "Collapse options" else "Expand options",
                        modifier = Modifier.size(18.dp),
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }

            AnimatedVisibility(visible = optionsExpanded) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        EffortOption.entries.forEach { eff ->
                            FilterChip(
                                selected = state.selectedEffort == eff,
                                onClick = { viewModel.setEffort(eff) },
                                label = { Text(eff.label, style = MaterialTheme.typography.labelSmall) },
                            )
                        }
                        FilterChip(
                            selected = state.selectedThinkingLevel.wire != "off",
                            onClick = { viewModel.cycleThinkingLevel() },
                            leadingIcon = {
                                Icon(
                                    Icons.Outlined.Psychology,
                                    contentDescription = "Thinking level",
                                    modifier = Modifier.size(15.dp),
                                )
                            },
                            label = {
                                Text(
                                    "Think: ${state.selectedThinkingLevel.label}",
                                    style = MaterialTheme.typography.labelSmall,
                                )
                            },
                        )
                        FilterChip(
                            selected = state.reviewPlanFirst,
                            onClick = { viewModel.setReviewPlanFirst(!state.reviewPlanFirst) },
                            label = { Text("Review plan", style = MaterialTheme.typography.labelSmall) },
                        )
                        FilterChip(
                            selected = state.disableTimeouts,
                            onClick = { viewModel.setDisableTimeouts(!state.disableTimeouts) },
                            label = { Text("No timeouts", style = MaterialTheme.typography.labelSmall) },
                        )
                    }

                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        listOf(
                            "web" to "Web",
                            "academic" to "Academic",
                            "discussions" to "Discussions",
                            "research_kb" to "Research KB",
                        ).forEach { (key, label) ->
                            FilterChip(
                                selected = state.selectedSources.contains(key),
                                onClick = { viewModel.toggleSource(key) },
                                label = { Text(label, style = MaterialTheme.typography.labelSmall) },
                            )
                        }
                    }

                    if (state.mcpServers.isNotEmpty()) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            state.mcpServers.forEach { srv ->
                                val isRequired = srv.scope == "global_required"
                                val selected = isRequired || state.selectedMcpServerIds.contains(srv.id)
                                FilterChip(
                                    selected = selected,
                                    onClick = { viewModel.toggleMcpServer(srv.id) },
                                    leadingIcon = if (isRequired) {
                                        {
                                            Icon(
                                                Icons.Outlined.Lock,
                                                contentDescription = "Required MCP server",
                                                modifier = Modifier.size(13.dp),
                                            )
                                        }
                                    } else {
                                        null
                                    },
                                    label = {
                                        Text(
                                            "MCP: ${srv.name}",
                                            style = MaterialTheme.typography.labelSmall,
                                        )
                                    },
                                )
                            }
                        }
                    }
                }
            }

            if (!state.voiceStatusMessage.isNullOrBlank()) {
                Text(
                    text = state.voiceStatusMessage,
                    style = MaterialTheme.typography.labelSmall,
                    color = if (state.isRecordingVoice) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.primary
                    },
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                OutlinedTextField(
                    value = state.queryDraft,
                    onValueChange = viewModel::updateQueryDraft,
                    modifier = Modifier.weight(1f),
                    placeholder = { Text("Ask anything…") },
                    maxLines = 4,
                    shape = RoundedCornerShape(14.dp),
                )
                IconButton(
                    onClick = onToggleMic,
                    enabled = !state.isTranscribingVoice && !state.isResearching,
                ) {
                    if (state.isTranscribingVoice) {
                        CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                    } else if (state.isRecordingVoice) {
                        Icon(
                            imageVector = Icons.Outlined.Stop,
                            contentDescription = "Stop recording",
                            tint = MaterialTheme.colorScheme.error,
                        )
                    } else {
                        Icon(
                            imageVector = Icons.Outlined.Mic,
                            contentDescription = "Voice input (STT)",
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                IconButton(
                    onClick = {
                        optionsExpanded = false
                        viewModel.sendResearchQuery()
                    },
                    enabled = state.queryDraft.isNotBlank() && !state.isResearching,
                ) {
                    if (state.isResearching) {
                        CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                    } else {
                        Icon(
                            imageVector = Icons.AutoMirrored.Filled.Send,
                            contentDescription = "Send",
                            tint = MaterialTheme.colorScheme.primary,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ResearchTurnCard(
    turn: ResearchTurn,
    isSpeaking: Boolean,
    isTtsLoading: Boolean,
    onToggleSpeak: () -> Unit,
    onOpenUrl: (String) -> Unit,
    onA2UIAction: (String, Map<String, String>) -> Unit,
    onApproveInterrupt: (String, Boolean) -> Unit,
) {
    var reasoningExpanded by remember { mutableStateOf(false) }
    var digestCopied by remember { mutableStateOf(false) }
    val clipboard = LocalClipboardManager.current
    LaunchedEffect(digestCopied) {
        if (digestCopied) {
            delay(1500)
            digestCopied = false
        }
    }

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        // User query heading
        Text(
            text = turn.query,
            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
            color = MaterialTheme.colorScheme.onBackground,
        )

        // Active status pill
        if (turn.isStreaming || turn.activeStep != null) {
            Surface(
                shape = RoundedCornerShape(999.dp),
                color = MaterialTheme.colorScheme.primaryContainer,
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (turn.isStreaming) {
                        CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
                    }
                    Text(
                        text = "${turn.effort.label} · ${turn.activeStep ?: "working"}",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onPrimaryContainer,
                    )
                }
            }
        }

        // Collapsible reasoning box
        if (turn.reasoningText.isNotBlank()) {
            Card(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { reasoningExpanded = !reasoningExpanded },
                shape = RoundedCornerShape(12.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.5f)),
            ) {
                Column(modifier = Modifier.padding(12.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "Thinking process (${turn.reasoningText.length} chars)",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Icon(
                            imageVector = if (reasoningExpanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                            contentDescription = null,
                        )
                    }
                    if (reasoningExpanded) {
                        Spacer(Modifier.height(6.dp))
                        Text(
                            text = turn.reasoningText,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }

        // Research Plan card (live & loaded from Library)
        turn.plan?.let { plan ->
            val interrupt = turn.pendingInterrupt
            val canApprove = plan.awaitingApproval || interrupt != null
            val interruptId = interrupt?.interruptId ?: "plan_approval:${plan.jobId}"
            ResearchPlanCard(
                plan = plan,
                onApprove = if (canApprove) {
                    { onApproveInterrupt(interruptId, true) }
                } else {
                    null
                },
                onCancel = if (canApprove) {
                    { onApproveInterrupt(interruptId, false) }
                } else {
                    null
                },
            )
        }

        // Subagent Board card (live & loaded from Library)
        if (turn.subagents.isNotEmpty()) {
            SubagentBoardCard(subagents = turn.subagents)
        }

        // Balanced/Fast research activity steps (searches & pages read)
        if (turn.researchSteps.isNotEmpty()) {
            ResearchStepsCard(steps = turn.researchSteps)
        }

        // If visual blocks arrived before any answer text (early during streaming), render them right away
        if (turn.answerText.isBlank() && turn.visualBlocks.isNotEmpty()) {
            turn.visualBlocks.forEach { block ->
                RichVisualBlockCard(block = block)
            }
        }

        // Additional A2UI v0.8 declarative surfaces not already rendered natively above
        val extraSurfaces = turn.a2uiSurfaces.filterNot { surf ->
            (turn.plan != null && surf.surfaceId.startsWith("plan_")) ||
                (turn.subagents.isNotEmpty() && surf.surfaceId.startsWith("subagents_")) ||
                (turn.visualBlocks.isNotEmpty() && surf.surfaceId.startsWith("ui_"))
        }
        extraSurfaces.forEach { surf ->
            A2UISurfaceCard(
                surface = surf,
                onAction = onA2UIAction,
            )
        }

        // Fallback HITL interrupt card if neither native Plan card nor A2UI surface rendered buttons
        val interrupt = turn.pendingInterrupt
        if (
            interrupt != null &&
            turn.plan?.awaitingApproval != true &&
            turn.a2uiSurfaces.none { it.surfaceId.startsWith("plan_") }
        ) {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer),
            ) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "Plan Approval Required",
                        style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                    )
                    Text(text = interrupt.message, style = MaterialTheme.typography.bodySmall)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = { onApproveInterrupt(interrupt.interruptId, true) }) {
                            Text("Approve Plan")
                        }
                        OutlinedButton(onClick = { onApproveInterrupt(interrupt.interruptId, false) }) {
                            Text("Cancel")
                        }
                    }
                }
            }
        }

        // Main synthesized Markdown report + inline Charts/Tables/Diagrams/Artifacts + Listen (TTS) action
        if (turn.answerText.isNotBlank()) {
            MarkdownAnswerView(
                rawAnswer = turn.answerText,
                visualBlocks = turn.visualBlocks,
                citations = turn.citations,
                onOpenUrl = onOpenUrl,
            )
            if (!turn.isStreaming) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End,
                ) {
                    val digest = turn.agenticDigest
                    if (!digest.isNullOrBlank()) {
                        TextButton(onClick = {
                            clipboard.setText(AnnotatedString(digest))
                            digestCopied = true
                        }) {
                            Icon(
                                imageVector = if (digestCopied) Icons.Outlined.Check else Icons.Outlined.AutoAwesome,
                                contentDescription = "Copy agentic digest",
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(Modifier.size(4.dp))
                            Text(
                                text = if (digestCopied) "Copied" else "Copy Digest",
                                style = MaterialTheme.typography.labelMedium,
                            )
                        }
                    }
                    TextButton(onClick = onToggleSpeak) {
                        if (isTtsLoading) {
                            CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
                        } else {
                            Icon(
                                imageVector = if (isSpeaking) Icons.Outlined.Stop else Icons.AutoMirrored.Outlined.VolumeUp,
                                contentDescription = if (isSpeaking) "Stop audio" else "Listen",
                                modifier = Modifier.size(16.dp),
                            )
                        }
                        Spacer(Modifier.size(4.dp))
                        Text(
                            text = if (isSpeaking) "Stop" else if (isTtsLoading) "Synthesizing…" else "Listen",
                            style = MaterialTheme.typography.labelMedium,
                        )
                    }
                }
            }
        }

        // Citations strip
        if (turn.citations.isNotEmpty()) {
            Text(
                text = "Sources (${turn.citations.size})",
                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
            )
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                turn.citations.take(12).forEach { c ->
                    Card(
                        modifier = Modifier.clickable { onOpenUrl(c.url) },
                        shape = RoundedCornerShape(10.dp),
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.5f)),
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = "[${c.index}] ${c.title.take(36)}",
                                style = MaterialTheme.typography.labelSmall,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Icon(
                                imageVector = Icons.AutoMirrored.Outlined.OpenInNew,
                                contentDescription = null,
                                modifier = Modifier.size(12.dp),
                                tint = MaterialTheme.colorScheme.primary,
                            )
                        }
                    }
                }
            }
        }

        // Error banner
        if (!turn.error.isNullOrBlank()) {
            Card(
                modifier = Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer),
                shape = RoundedCornerShape(10.dp),
            ) {
                Text(
                    text = turn.error,
                    modifier = Modifier.padding(12.dp),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onErrorContainer,
                )
            }
        }

        HorizontalDivider(color = MaterialTheme.colorScheme.outline.copy(alpha = 0.3f))
    }
}

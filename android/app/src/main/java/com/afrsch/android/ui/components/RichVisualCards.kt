package com.afrsch.android.ui.components

import android.annotation.SuppressLint
import android.webkit.WebView
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.RadioButtonUnchecked
import androidx.compose.material.icons.outlined.RemoveCircleOutline
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.afrsch.android.data.ResearchPlanUi
import com.afrsch.android.data.RichVisualBlock
import com.afrsch.android.data.SubagentStatusItem
import kotlin.math.max

private val SeriesPalette = listOf(
    Color(0xFF0EA5E9), // Sky-500
    Color(0xFF10B981), // Emerald-500
    Color(0xFFF59E0B), // Amber-500
    Color(0xFF8B5CF6), // Violet-500
    Color(0xFFEC4899), // Pink-500
)

@Composable
fun ResearchPlanCard(
    plan: ResearchPlanUi,
    onApprove: (() -> Unit)? = null,
    onCancel: (() -> Unit)? = null,
) {
    val defaultExpanded = plan.awaitingApproval || plan.status == "running" || plan.status == "planning"
    var expanded by remember(plan.jobId) { mutableStateOf(defaultExpanded) }
    val completed = plan.steps.count { it.status == "completed" }

    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.6f)),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded },
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = plan.title.ifBlank { "Research Plan" },
                        style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                    )
                    Text(
                        text = "${plan.effort} · ${plan.status} · $completed/${plan.steps.size} steps",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Icon(
                    imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                    contentDescription = null,
                )
            }

            if (expanded && plan.steps.isNotEmpty()) {
                HorizontalDivider(color = MaterialTheme.colorScheme.outline.copy(alpha = 0.4f))
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    plan.steps.forEach { step ->
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            when (step.status) {
                                "completed" -> Icon(
                                    Icons.Outlined.CheckCircle,
                                    contentDescription = "Done",
                                    tint = Color(0xFF10B981),
                                    modifier = Modifier.size(16.dp).padding(top = 2.dp),
                                )
                                "running" -> CircularProgressIndicator(
                                    modifier = Modifier.size(15.dp).padding(top = 2.dp),
                                    strokeWidth = 2.dp,
                                )
                                "failed" -> Icon(
                                    Icons.Outlined.ErrorOutline,
                                    contentDescription = "Failed",
                                    tint = MaterialTheme.colorScheme.error,
                                    modifier = Modifier.size(16.dp).padding(top = 2.dp),
                                )
                                "skipped" -> Icon(
                                    Icons.Outlined.RemoveCircleOutline,
                                    contentDescription = "Skipped",
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.6f),
                                    modifier = Modifier.size(16.dp).padding(top = 2.dp),
                                )
                                else -> Icon(
                                    Icons.Outlined.RadioButtonUnchecked,
                                    contentDescription = "Pending",
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(16.dp).padding(top = 2.dp),
                                )
                            }
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = step.title,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = if (step.status == "skipped") {
                                        MaterialTheme.colorScheme.onSurfaceVariant
                                    } else {
                                        MaterialTheme.colorScheme.onSurface
                                    },
                                )
                                if (!step.specialist.isNullOrBlank() || !step.note.isNullOrBlank()) {
                                    Text(
                                        text = listOfNotNull(step.specialist, step.note).joinToString(" · "),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            if (plan.awaitingApproval && onApprove != null && onCancel != null) {
                HorizontalDivider(color = MaterialTheme.colorScheme.outline.copy(alpha = 0.4f))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = onApprove, shape = RoundedCornerShape(10.dp)) {
                        Text("Approve Plan")
                    }
                    OutlinedButton(onClick = onCancel, shape = RoundedCornerShape(10.dp)) {
                        Text("Cancel")
                    }
                }
            }
        }
    }
}

@Composable
fun SubagentBoardCard(
    subagents: List<SubagentStatusItem>,
) {
    if (subagents.isEmpty()) return
    val anyActive = subagents.any { it.status == "running" || it.status == "queued" }
    var expanded by remember(subagents.size, anyActive) { mutableStateOf(anyActive) }
    val completed = subagents.count { it.status == "completed" }
    val rolesSummary = subagents.joinToString(" · ") { it.name }

    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.6f)),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded },
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "Research Subagents ($completed/${subagents.size})",
                        style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                    )
                    Text(
                        text = rolesSummary,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Icon(
                    imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                    contentDescription = null,
                )
            }

            if (expanded) {
                HorizontalDivider(color = MaterialTheme.colorScheme.outline.copy(alpha = 0.4f))
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    subagents.forEach { sa ->
                        val statusColor = when (sa.status) {
                            "completed" -> Color(0xFF10B981)
                            "running" -> MaterialTheme.colorScheme.primary
                            "failed" -> MaterialTheme.colorScheme.error
                            else -> MaterialTheme.colorScheme.onSurfaceVariant
                        }
                        Surface(
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(10.dp),
                            color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                        ) {
                            Column(
                                modifier = Modifier.padding(10.dp),
                                verticalArrangement = Arrangement.spacedBy(3.dp),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        text = sa.name,
                                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                        color = MaterialTheme.colorScheme.primary,
                                    )
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        if (sa.status == "running") {
                                            CircularProgressIndicator(
                                                modifier = Modifier.size(11.dp),
                                                strokeWidth = 1.8.dp,
                                            )
                                        }
                                        Text(
                                            text = sa.status,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = statusColor,
                                        )
                                    }
                                }
                                if (sa.description.isNotBlank()) {
                                    Text(
                                        text = sa.description,
                                        style = MaterialTheme.typography.bodySmall,
                                        maxLines = 3,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                if (sa.maxSteps > 0 || sa.pagesRead > 0) {
                                    Text(
                                        text = buildString {
                                            if (sa.maxSteps > 0) append("${sa.stepsUsed}/${sa.maxSteps} steps")
                                            if (sa.pagesRead > 0) {
                                                if (isNotEmpty()) append(" · ")
                                                append("${sa.pagesRead} pages read")
                                            }
                                        },
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                if (!sa.summary.isNullOrBlank()) {
                                    Text(
                                        text = sa.summary,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 3,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                if (!sa.error.isNullOrBlank()) {
                                    Text(
                                        text = sa.error,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.error,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun ResearchStepsCard(steps: List<String>) {
    if (steps.isEmpty()) return
    var expanded by remember { mutableStateOf(false) }

    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.6f)),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded },
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "Research activity (${steps.size} steps)",
                    style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                )
                Icon(
                    imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                    contentDescription = null,
                )
            }
            if (expanded) {
                HorizontalDivider(color = MaterialTheme.colorScheme.outline.copy(alpha = 0.35f))
                steps.forEach { step ->
                    Text(
                        text = "• $step",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
}

@Composable
fun RichVisualBlockCard(
    block: RichVisualBlock,
    citationUrlMap: Map<Int, String> = emptyMap(),
    onOpenUrl: (String) -> Unit = {},
) {
    when (block) {
        is RichVisualBlock.ComparisonTable -> ComparisonTableCard(block, citationUrlMap, onOpenUrl)
        is RichVisualBlock.Chart -> ChartCard(block)
        is RichVisualBlock.Diagram -> MermaidDiagramCard(block)
        is RichVisualBlock.Artifact -> ArtifactCard(block)
    }
}

@Composable
private fun ComparisonTableCard(
    block: RichVisualBlock.ComparisonTable,
    citationUrlMap: Map<Int, String>,
    onOpenUrl: (String) -> Unit,
) {
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.6f)),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                text = block.title,
                style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
            )
            if (!block.subtitle.isNullOrBlank()) {
                Text(
                    text = block.subtitle,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
            ) {
                // Header row
                Row(
                    modifier = Modifier
                        .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.65f))
                        .padding(vertical = 8.dp, horizontal = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    block.columns.forEach { (key, label) ->
                        Text(
                            text = label,
                            modifier = Modifier.widthIn(min = 96.dp, max = 180.dp),
                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                            color = if (key == block.highlightColumn) {
                                MaterialTheme.colorScheme.primary
                            } else {
                                MaterialTheme.colorScheme.onSurface
                            },
                        )
                    }
                }
                HorizontalDivider(color = MaterialTheme.colorScheme.outline.copy(alpha = 0.5f))

                block.rows.forEachIndexed { rIdx, row ->
                    Row(
                        modifier = Modifier
                            .background(
                                if (rIdx % 2 == 1) {
                                    MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.25f)
                                } else {
                                    Color.Transparent
                                },
                            )
                            .padding(vertical = 8.dp, horizontal = 8.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        block.columns.forEach { (key, _) ->
                            val cellColor = if (key == block.highlightColumn) {
                                MaterialTheme.colorScheme.primary
                            } else {
                                MaterialTheme.colorScheme.onSurface
                            }
                            InlineMarkdownText(
                                text = row[key] ?: "—",
                                style = MaterialTheme.typography.bodySmall.copy(
                                    fontWeight = if (key == block.highlightColumn) FontWeight.SemiBold else FontWeight.Normal,
                                ),
                                color = cellColor,
                                citationUrlMap = citationUrlMap,
                                onOpenUrl = onOpenUrl,
                                modifier = Modifier.widthIn(min = 96.dp, max = 180.dp),
                            )
                        }
                    }
                    HorizontalDivider(color = MaterialTheme.colorScheme.outline.copy(alpha = 0.25f))
                }
            }

            if (!block.footnote.isNullOrBlank()) {
                Text(
                    text = block.footnote,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun ChartCard(block: RichVisualBlock.Chart) {
    val allValues = block.series.flatMap { s -> s.points.map { it.second } }
    val maxVal = max(allValues.maxOrNull() ?: 1.0, 0.0001)
    val unitSuffix = if (!block.unit.isNullOrBlank()) " ${block.unit}" else ""

    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.6f)),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(
                text = block.title,
                style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
            )
            if (!block.subtitle.isNullOrBlank()) {
                Text(
                    text = block.subtitle,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            // Legend if multiple series
            if (block.series.size > 1) {
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    block.series.forEachIndexed { idx, s ->
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(9.dp)
                                    .clip(CircleShape)
                                    .background(SeriesPalette[idx % SeriesPalette.size]),
                            )
                            Text(text = s.name, style = MaterialTheme.typography.labelSmall)
                        }
                    }
                }
            }

            if (block.chartType == "line" && block.series.any { it.points.size >= 2 }) {
                val gridColor = MaterialTheme.colorScheme.outline.copy(alpha = 0.35f)
                Canvas(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(170.dp)
                        .padding(vertical = 8.dp),
                ) {
                    val padL = 12f
                    val padR = 12f
                    val padT = 12f
                    val padB = 12f
                    val w = size.width - padL - padR
                    val h = size.height - padT - padB

                    for (g in 0..3) {
                        val y = padT + h * (g / 3f)
                        drawLine(gridColor, Offset(padL, y), Offset(padL + w, y), strokeWidth = 1f)
                    }

                    block.series.forEachIndexed { sIdx, s ->
                        val color = SeriesPalette[sIdx % SeriesPalette.size]
                        val pts = s.points
                        if (pts.isEmpty()) return@forEachIndexed
                        val path = Path()
                        pts.forEachIndexed { pIdx, (_, v) ->
                            val x = if (pts.size == 1) padL + w / 2f else padL + w * (pIdx.toFloat() / (pts.size - 1))
                            val y = padT + h * (1f - (v / maxVal).toFloat().coerceIn(0f, 1f))
                            if (pIdx == 0) path.moveTo(x, y) else path.lineTo(x, y)
                        }
                        drawPath(path, color = color, style = Stroke(width = 5f, cap = StrokeCap.Round))
                        pts.forEachIndexed { pIdx, (_, v) ->
                            val x = if (pts.size == 1) padL + w / 2f else padL + w * (pIdx.toFloat() / (pts.size - 1))
                            val y = padT + h * (1f - (v / maxVal).toFloat().coerceIn(0f, 1f))
                            drawCircle(color = color, radius = 7f, center = Offset(x, y))
                        }
                    }
                }

                // Value breakdown below line chart
                block.series.forEachIndexed { sIdx, s ->
                    val color = SeriesPalette[sIdx % SeriesPalette.size]
                    Text(
                        text = "${s.name}: " + s.points.joinToString(" · ") { (lbl, v) -> "$lbl=${formatNum(v)}$unitSuffix" },
                        style = MaterialTheme.typography.labelSmall,
                        color = color,
                    )
                }
            } else {
                // Bar / Horizontal Bar native chart
                val labels = block.series.flatMap { s -> s.points.map { it.first } }.distinct()
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    labels.forEach { label ->
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(
                                text = label,
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurface,
                            )
                            block.series.forEachIndexed { sIdx, s ->
                                val pt = s.points.firstOrNull { it.first == label } ?: return@forEachIndexed
                                val frac = (pt.second / maxVal).toFloat().coerceIn(0.02f, 1f)
                                val barColor = SeriesPalette[sIdx % SeriesPalette.size]
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .weight(1f)
                                            .height(14.dp)
                                            .clip(RoundedCornerShape(7.dp))
                                            .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f)),
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .fillMaxWidth(frac)
                                                .height(14.dp)
                                                .clip(RoundedCornerShape(7.dp))
                                                .background(barColor),
                                        )
                                    }
                                    Text(
                                        text = "${formatNum(pt.second)}$unitSuffix",
                                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                                        modifier = Modifier.widthIn(min = 52.dp),
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun MermaidDiagramCard(block: RichVisualBlock.Diagram) {
    var showCode by remember { mutableStateOf(false) }
    val dark = isSystemInDarkTheme()
    val bgHex = if (dark) "#161B22" else "#FFFFFF"
    val fgHex = if (dark) "#F0F6FC" else "#0D1117"
    val themeName = if (dark) "dark" else "default"
    val escapedCode = block.code
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")

    val html = remember(block.code, dark) {
        """
        <!DOCTYPE html>
        <html>
        <head>
          <meta name="viewport" content="width=device-width, initial-scale=1.0" />
          <style>
            html, body { margin: 0; padding: 10px; background: $bgHex; color: $fgHex; font-family: sans-serif; }
            .mermaid { display: flex; justify-content: center; overflow-x: auto; }
            svg { max-width: 100%; height: auto; }
            #fallback { display: none; font-size: 12px; opacity: 0.75; white-space: pre-wrap; font-family: monospace; }
          </style>
          <script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script>
        </head>
        <body>
          <div class="mermaid">$escapedCode</div>
          <pre id="fallback">$escapedCode</pre>
          <script>
            (function() {
              try {
                if (typeof mermaid !== 'undefined') {
                  mermaid.initialize({ startOnLoad: false, theme: '$themeName', securityLevel: 'loose' });
                  mermaid.run({ querySelector: '.mermaid' }).catch(function() {
                    document.querySelector('.mermaid').style.display = 'none';
                    document.getElementById('fallback').style.display = 'block';
                  });
                } else {
                  document.querySelector('.mermaid').style.display = 'none';
                  document.getElementById('fallback').style.display = 'block';
                }
              } catch (e) {
                document.querySelector('.mermaid').style.display = 'none';
                document.getElementById('fallback').style.display = 'block';
              }
            })();
          </script>
        </body>
        </html>
        """.trimIndent()
    }

    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.6f)),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = block.title,
                        style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                    )
                    if (!block.subtitle.isNullOrBlank()) {
                        Text(
                            text = block.subtitle,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                TextButton(onClick = { showCode = !showCode }) {
                    Text(if (showCode) "Visual" else "Code", style = MaterialTheme.typography.labelSmall)
                }
            }

            if (showCode) {
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(8.dp),
                    color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f),
                ) {
                    Text(
                        text = block.code,
                        modifier = Modifier.padding(10.dp),
                        style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                    )
                }
            } else {
                AndroidView(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(260.dp)
                        .clip(RoundedCornerShape(10.dp)),
                    factory = { ctx ->
                        WebView(ctx).apply {
                            settings.javaScriptEnabled = true
                            settings.domStorageEnabled = true
                            settings.loadWithOverviewMode = true
                            settings.useWideViewPort = true
                            settings.builtInZoomControls = true
                            settings.displayZoomControls = false
                            tag = html
                            loadDataWithBaseURL("https://cdn.jsdelivr.net", html, "text/html", "UTF-8", null)
                        }
                    },
                    update = { wv ->
                        if (wv.tag != html) {
                            wv.tag = html
                            wv.loadDataWithBaseURL("https://cdn.jsdelivr.net", html, "text/html", "UTF-8", null)
                        }
                    },
                )
            }
        }
    }
}

@Composable
private fun ArtifactCard(block: RichVisualBlock.Artifact) {
    var expanded by remember { mutableStateOf(false) }
    val clipboard = LocalClipboardManager.current

    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.6f)),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    modifier = Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Description,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(18.dp),
                    )
                    Column {
                        Text(
                            text = block.title,
                            style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                        )
                        Text(
                            text = listOfNotNull(block.artifactType, block.filename).joinToString(" · "),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    TextButton(onClick = { clipboard.setText(AnnotatedString(block.content)) }) {
                        Icon(Icons.Outlined.ContentCopy, contentDescription = "Copy", modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("Copy", style = MaterialTheme.typography.labelSmall)
                    }
                    TextButton(onClick = { expanded = !expanded }) {
                        Text(if (expanded) "Hide" else "View", style = MaterialTheme.typography.labelSmall)
                    }
                }
            }

            if (expanded) {
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(8.dp),
                    color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                ) {
                    Text(
                        text = block.content,
                        modifier = Modifier.padding(10.dp),
                        style = MaterialTheme.typography.bodySmall.copy(
                            fontFamily = if (block.artifactType == "code" || block.artifactType == "json") {
                                FontFamily.Monospace
                            } else {
                                FontFamily.Default
                            },
                        ),
                    )
                }
            }
        }
    }
}

private fun formatNum(v: Double): String {
    return if (v % 1.0 == 0.0) v.toLong().toString() else String.format("%.1f", v)
}

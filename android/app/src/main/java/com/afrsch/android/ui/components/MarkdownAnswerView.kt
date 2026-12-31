package com.afrsch.android.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.ClickableText
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.afrsch.android.data.CitationItem
import com.afrsch.android.data.RichVisualBlock

private sealed class MdElement {
    data class Heading(val level: Int, val text: String) : MdElement()
    data class Paragraph(val text: String) : MdElement()
    data class BulletItem(val prefix: String, val text: String) : MdElement()
    data class BlockQuote(val text: String) : MdElement()
    data class CodeBlock(val language: String, val code: String) : MdElement()
    data class Table(val headers: List<String>, val rows: List<List<String>>) : MdElement()
    data class InlineUiRef(val blockId: String) : MdElement()
    data object Divider : MdElement()
}

private val UIBLOCK_LINE_REGEX = Regex("<uiblock\\s+id=[\"']([^\"']+)[\"'][^>]*>(?:\\s*</uiblock>)?", RegexOption.IGNORE_CASE)
private val ORDERED_LIST_REGEX = Regex("^(\\d+\\.)\\s+(.*)$")
private val TABLE_SEP_REGEX = Regex("^\\|?\\s*:?-{2,}:?\\s*(\\|\\s*:?-{2,}:?\\s*)+\\|?$")

private fun parseMarkdownElements(raw: String): List<MdElement> {
    if (raw.isBlank()) return emptyList()
    // Ensure <uiblock ...> tags sit on their own lines so they split cleanly inline
    val normalized = UIBLOCK_LINE_REGEX.replace(raw) { m -> "\n${m.value}\n" }
    val lines = normalized.replace("\r\n", "\n").split("\n")
    val out = mutableListOf<MdElement>()
    var i = 0

    while (i < lines.size) {
        val rawLine = lines[i]
        val trimmed = rawLine.trim()

        if (trimmed.isEmpty()) {
            i++
            continue
        }

        // Inline <uiblock id="..."></uiblock>
        val uiMatch = UIBLOCK_LINE_REGEX.matchEntire(trimmed)
        if (uiMatch != null) {
            out.add(MdElement.InlineUiRef(uiMatch.groupValues[1]))
            i++
            continue
        }

        // Fenced code block (```lang ... ```)
        if (trimmed.startsWith("```")) {
            val lang = trimmed.removePrefix("```").trim().lowercase()
            val sb = StringBuilder()
            i++
            while (i < lines.size && !lines[i].trim().startsWith("```")) {
                if (sb.isNotEmpty()) sb.append("\n")
                sb.append(lines[i])
                i++
            }
            if (i < lines.size) i++ // consume closing ```
            out.add(MdElement.CodeBlock(lang, sb.toString()))
            continue
        }

        // Horizontal rule
        if (trimmed == "---" || trimmed == "***" || trimmed == "___") {
            out.add(MdElement.Divider)
            i++
            continue
        }

        // Headings
        val headingMatch = Regex("^(#{1,4})\\s+(.+)$").matchEntire(trimmed)
        if (headingMatch != null) {
            out.add(MdElement.Heading(headingMatch.groupValues[1].length, headingMatch.groupValues[2].trim()))
            i++
            continue
        }

        // Markdown Table (header line with | followed by separator line)
        if (trimmed.contains("|") && i + 1 < lines.size && TABLE_SEP_REGEX.matches(lines[i + 1].trim())) {
            val headers = splitTableRow(trimmed)
            val rows = mutableListOf<List<String>>()
            i += 2
            while (i < lines.size) {
                val rLine = lines[i].trim()
                if (rLine.isEmpty() || !rLine.contains("|")) break
                rows.add(splitTableRow(rLine))
                i++
            }
            if (headers.isNotEmpty()) {
                out.add(MdElement.Table(headers, rows))
            }
            continue
        }

        // Blockquote
        if (trimmed.startsWith(">")) {
            val qLines = mutableListOf<String>()
            while (i < lines.size && lines[i].trim().startsWith(">")) {
                qLines.add(lines[i].trim().removePrefix(">").trim())
                i++
            }
            out.add(MdElement.BlockQuote(qLines.joinToString("\n")))
            continue
        }

        // Unordered list item
        if (trimmed.startsWith("- ") || trimmed.startsWith("* ") || trimmed.startsWith("• ")) {
            out.add(MdElement.BulletItem("•", trimmed.drop(2).trim()))
            i++
            continue
        }

        // Ordered list item
        val olMatch = ORDERED_LIST_REGEX.matchEntire(trimmed)
        if (olMatch != null) {
            out.add(MdElement.BulletItem(olMatch.groupValues[1], olMatch.groupValues[2].trim()))
            i++
            continue
        }

        // Regular paragraph (accumulate consecutive plain lines)
        val pLines = mutableListOf<String>()
        while (i < lines.size) {
            val l = lines[i].trim()
            if (l.isEmpty() ||
                l.startsWith("#") ||
                l.startsWith("```") ||
                l.startsWith(">") ||
                l.startsWith("- ") ||
                l.startsWith("* ") ||
                l.startsWith("• ") ||
                l == "---" ||
                l == "***" ||
                ORDERED_LIST_REGEX.matches(l) ||
                UIBLOCK_LINE_REGEX.matches(l) ||
                (l.contains("|") && i + 1 < lines.size && TABLE_SEP_REGEX.matches(lines[i + 1].trim()))
            ) {
                break
            }
            pLines.add(l)
            i++
        }
        if (pLines.isNotEmpty()) {
            out.add(MdElement.Paragraph(pLines.joinToString(" ")))
        }
    }

    return out
}

private fun splitTableRow(line: String): List<String> {
    return line
        .trim()
        .removePrefix("|")
        .removeSuffix("|")
        .split("|")
        .map { it.trim() }
}

private val INLINE_TOKEN_REGEX = Regex(
    "(\\[([^\\]]+)\\]\\((https?://[^)]+)\\)|\\*\\*([^*]+)\\*\\*|__([^_]+)__|`([^`]+)`|\\*([^*\\n]+)\\*|(\\[\\d+\\]))",
)

@Composable
private fun rememberInlineAnnotatedString(
    text: String,
    citationUrlMap: Map<Int, String>,
): AnnotatedString {
    val primaryColor = MaterialTheme.colorScheme.primary
    val codeBg = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.7f)
    return remember(text, citationUrlMap, primaryColor, codeBg) {
        buildAnnotatedString {
            var cursor = 0
            for (match in INLINE_TOKEN_REGEX.findAll(text)) {
                if (match.range.first > cursor) {
                    append(text.substring(cursor, match.range.first))
                }
                val linkLabel = match.groups[2]?.value
                val linkUrl = match.groups[3]?.value
                val boldStar = match.groups[4]?.value
                val boldUnder = match.groups[5]?.value
                val inlineCode = match.groups[6]?.value
                val italicText = match.groups[7]?.value
                val citation = match.groups[8]?.value

                when {
                    linkLabel != null && linkUrl != null -> {
                        pushStringAnnotation(tag = "URL", annotation = linkUrl)
                        withStyle(
                            SpanStyle(
                                color = primaryColor,
                                textDecoration = TextDecoration.Underline,
                                fontWeight = FontWeight.Medium,
                            ),
                        ) {
                            append(linkLabel)
                        }
                        pop()
                    }

                    boldStar != null || boldUnder != null -> {
                        withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                            append(boldStar ?: boldUnder.orEmpty())
                        }
                    }

                    inlineCode != null -> {
                        withStyle(
                            SpanStyle(
                                fontFamily = FontFamily.Monospace,
                                background = codeBg,
                                fontSize = 12.5.sp,
                            ),
                        ) {
                            append(" $inlineCode ")
                        }
                    }

                    italicText != null -> {
                        withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                            append(italicText)
                        }
                    }

                    citation != null -> {
                        val num = citation.removeSurrounding("[", "]").toIntOrNull()
                        val url = num?.let { citationUrlMap[it] }
                        if (!url.isNullOrBlank()) {
                            pushStringAnnotation(tag = "URL", annotation = url)
                            withStyle(
                                SpanStyle(
                                    color = primaryColor,
                                    fontWeight = FontWeight.SemiBold,
                                    textDecoration = TextDecoration.Underline,
                                    fontSize = 12.sp,
                                ),
                            ) {
                                append(citation)
                            }
                            pop()
                        } else {
                            withStyle(
                                SpanStyle(
                                    color = primaryColor,
                                    fontWeight = FontWeight.SemiBold,
                                    fontSize = 12.sp,
                                ),
                            ) {
                                append(citation)
                            }
                        }
                    }

                    else -> append(match.value)
                }
                cursor = match.range.last + 1
            }
            if (cursor < text.length) {
                append(text.substring(cursor))
            }
        }
    }
}

@Suppress("DEPRECATION")
@Composable
internal fun InlineMarkdownText(
    text: String,
    style: androidx.compose.ui.text.TextStyle,
    color: Color,
    citationUrlMap: Map<Int, String>,
    onOpenUrl: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val annotated = rememberInlineAnnotatedString(text, citationUrlMap)
    val hasUrls = remember(annotated) {
        annotated.getStringAnnotations("URL", 0, annotated.length).isNotEmpty()
    }
    if (hasUrls) {
        ClickableText(
            text = annotated,
            modifier = modifier,
            style = style.copy(color = color),
            onClick = { offset ->
                annotated.getStringAnnotations("URL", offset, offset).firstOrNull()?.let { ann ->
                    onOpenUrl(ann.item)
                }
            },
        )
    } else {
        Text(
            text = annotated,
            modifier = modifier,
            style = style,
            color = color,
        )
    }
}

/**
 * Renders full Markdown reports with inline `<uiblock id="...">` visual blocks,
 * native scrollable Markdown tables, fenced Mermaid diagrams, fenced code blocks,
 * headings, lists, blockquotes, bold/italic/inline-code, clickable links, and clickable footnotes.
 */
@Composable
fun MarkdownAnswerView(
    rawAnswer: String,
    visualBlocks: List<RichVisualBlock>,
    citations: List<CitationItem> = emptyList(),
    onOpenUrl: (String) -> Unit,
) {
    val blockMap = remember(visualBlocks) { visualBlocks.associateBy { it.id } }
    val citationUrlMap = remember(citations) {
        citations.filter { it.url.isNotBlank() }.associate { it.index to it.url }
    }
    val elements = remember(rawAnswer) { parseMarkdownElements(rawAnswer) }
    val inlineIds = remember(elements) {
        elements.filterIsInstance<MdElement.InlineUiRef>().map { it.blockId }.toSet()
    }
    val unplacedVisuals = remember(visualBlocks, inlineIds) {
        visualBlocks.filterNot { inlineIds.contains(it.id) }
    }

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        // Render structured UI visual blocks (charts, comparison tables, Mermaid diagrams, artifacts)
        // that were not embedded inline via <uiblock id="..."> prominently at the top of the answer.
        if (unplacedVisuals.isNotEmpty()) {
            unplacedVisuals.forEach { block ->
                RichVisualBlockCard(
                    block = block,
                    citationUrlMap = citationUrlMap,
                    onOpenUrl = onOpenUrl,
                )
            }
            Spacer(Modifier.height(2.dp))
        }

        elements.forEachIndexed { idx, el ->
            when (el) {
                is MdElement.InlineUiRef -> {
                    blockMap[el.blockId]?.let { block ->
                        RichVisualBlockCard(
                            block = block,
                            citationUrlMap = citationUrlMap,
                            onOpenUrl = onOpenUrl,
                        )
                    }
                }

                is MdElement.Heading -> {
                    val style = when (el.level) {
                        1 -> MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold)
                        2 -> MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold)
                        3 -> MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold)
                        else -> MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold)
                    }
                    if (idx > 0) Spacer(Modifier.height(2.dp))
                    InlineMarkdownText(
                        text = el.text,
                        style = style,
                        color = MaterialTheme.colorScheme.onBackground,
                        citationUrlMap = citationUrlMap,
                        onOpenUrl = onOpenUrl,
                    )
                }

                is MdElement.Paragraph -> {
                    InlineMarkdownText(
                        text = el.text,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onBackground,
                        citationUrlMap = citationUrlMap,
                        onOpenUrl = onOpenUrl,
                    )
                }

                is MdElement.BulletItem -> {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Text(
                            text = el.prefix,
                            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                            color = MaterialTheme.colorScheme.primary,
                        )
                        InlineMarkdownText(
                            text = el.text,
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onBackground,
                            citationUrlMap = citationUrlMap,
                            onOpenUrl = onOpenUrl,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }

                is MdElement.BlockQuote -> {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(IntrinsicSize.Min)
                            .background(
                                MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.4f),
                                RoundedCornerShape(8.dp),
                            ),
                    ) {
                        Box(
                            modifier = Modifier
                                .width(4.dp)
                                .fillMaxHeight()
                                .background(
                                    MaterialTheme.colorScheme.primary,
                                    RoundedCornerShape(topStart = 8.dp, bottomStart = 8.dp),
                                ),
                        )
                        InlineMarkdownText(
                            text = el.text,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            citationUrlMap = citationUrlMap,
                            onOpenUrl = onOpenUrl,
                            modifier = Modifier.padding(10.dp),
                        )
                    }
                }

                is MdElement.Divider -> {
                    HorizontalDivider(color = MaterialTheme.colorScheme.outline.copy(alpha = 0.4f))
                }

                is MdElement.Table -> {
                    MarkdownTableCard(
                        headers = el.headers,
                        rows = el.rows,
                        citationUrlMap = citationUrlMap,
                        onOpenUrl = onOpenUrl,
                    )
                }

                is MdElement.CodeBlock -> {
                    if (el.language == "mermaid") {
                        RichVisualBlockCard(
                            block = RichVisualBlock.Diagram(
                                id = "md_mermaid_$idx",
                                title = "Diagram",
                                code = el.code,
                            ),
                            citationUrlMap = citationUrlMap,
                            onOpenUrl = onOpenUrl,
                        )
                    } else {
                        MarkdownCodeCard(language = el.language, code = el.code)
                    }
                }
            }
        }
    }
}

@Composable
private fun MarkdownTableCard(
    headers: List<String>,
    rows: List<List<String>>,
    citationUrlMap: Map<Int, String>,
    onOpenUrl: (String) -> Unit,
) {
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.55f)),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(8.dp),
        ) {
            Row(
                modifier = Modifier
                    .background(
                        MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.7f),
                        RoundedCornerShape(6.dp),
                    )
                    .padding(vertical = 8.dp, horizontal = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                headers.forEach { header ->
                    InlineMarkdownText(
                        text = header,
                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = MaterialTheme.colorScheme.onSurface,
                        citationUrlMap = citationUrlMap,
                        onOpenUrl = onOpenUrl,
                        modifier = Modifier.widthIn(min = 96.dp, max = 200.dp),
                    )
                }
            }

            rows.forEachIndexed { rIdx, row ->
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
                    headers.indices.forEach { cIdx ->
                        val cell = row.getOrNull(cIdx).orEmpty().ifBlank { "—" }
                        InlineMarkdownText(
                            text = cell,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurface,
                            citationUrlMap = citationUrlMap,
                            onOpenUrl = onOpenUrl,
                            modifier = Modifier.widthIn(min = 96.dp, max = 200.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MarkdownCodeCard(
    language: String,
    code: String,
) {
    val clipboard = LocalClipboardManager.current
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f),
        ),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.5f)),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.85f))
                    .padding(horizontal = 12.dp, vertical = 2.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = language.ifBlank { "code" },
                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                TextButton(onClick = { clipboard.setText(AnnotatedString(code)) }) {
                    Icon(Icons.Outlined.ContentCopy, contentDescription = "Copy code", modifier = Modifier.size(13.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("Copy", style = MaterialTheme.typography.labelSmall)
                }
            }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(12.dp),
            ) {
                Text(
                    text = code,
                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                    color = MaterialTheme.colorScheme.onSurface,
                )
            }
        }
    }
}

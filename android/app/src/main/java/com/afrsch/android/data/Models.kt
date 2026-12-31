package com.afrsch.android.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

enum class EffortOption(val wire: String, val label: String) {
    AUTO("auto", "Auto"),
    FAST("fast", "Fast"),
    BALANCED("balanced", "Balanced"),
    QUALITY("quality", "Quality"),
    DEEP("deep", "Deep"),
}

enum class ThinkingLevelOption(val wire: String, val label: String) {
    AUTO("auto", "Auto"),
    OFF("off", "Off"),
    LOW("low", "Low"),
    MEDIUM("medium", "Med"),
    HIGH("high", "High"),
}

enum class MeasurementUnits(val wire: String, val label: String, val directive: String) {
    AUTO(
        "auto",
        "Auto (match query)",
        "Measurement units: match the user's query units consistently; convert tool outputs (kg/lb, °C/°F, distances) to match those units.",
    ),
    IMPERIAL(
        "imperial",
        "Imperial (lb, mi, °F)",
        "Measurement units: always present measurements consistently in US imperial units (lb, mi, ft, °F); convert metric tool outputs, including kg, accordingly.",
    ),
    METRIC(
        "metric",
        "Metric (kg, km, °C)",
        "Measurement units: always present measurements consistently in metric units (kg, km, m, °C); convert imperial tool outputs accordingly.",
    ),
}

enum class ThemeMode(val wire: String, val label: String) {
    SYSTEM("system", "System"),
    LIGHT("light", "Light"),
    DARK("dark", "Dark"),
}

data class A2UISurfaceState(
    val surfaceId: String,
    val root: String,
    val components: Map<String, JsonObject>,
    val dataModel: Map<String, String> = emptyMap(),
)

data class SubagentStatusItem(
    val id: String,
    val name: String,
    val description: String,
    val status: String, // queued | running | completed | failed | cancelled
    val stepsUsed: Int = 0,
    val maxSteps: Int = 0,
    val pagesRead: Int = 0,
    val summary: String? = null,
    val error: String? = null,
)

data class ResearchPlanStepUi(
    val id: String,
    val title: String,
    val specialist: String? = null,
    val status: String = "pending",
    val note: String? = null,
)

data class ResearchPlanUi(
    val jobId: String,
    val title: String,
    val effort: String,
    val status: String,
    val awaitingApproval: Boolean = false,
    val steps: List<ResearchPlanStepUi> = emptyList(),
)

data class ChartSeriesUi(
    val name: String,
    val points: List<Pair<String, Double>>,
)

sealed class RichVisualBlock {
    abstract val id: String
    abstract val title: String

    data class ComparisonTable(
        override val id: String,
        override val title: String,
        val subtitle: String? = null,
        val columns: List<Pair<String, String>>, // key to label
        val rows: List<Map<String, String>>,
        val highlightColumn: String? = null,
        val footnote: String? = null,
    ) : RichVisualBlock()

    data class Chart(
        override val id: String,
        override val title: String,
        val subtitle: String? = null,
        val chartType: String = "bar", // bar | horizontal_bar | line
        val unit: String? = null,
        val series: List<ChartSeriesUi>,
    ) : RichVisualBlock()

    data class Diagram(
        override val id: String,
        override val title: String,
        val subtitle: String? = null,
        val code: String,
    ) : RichVisualBlock()

    data class Artifact(
        override val id: String,
        override val title: String,
        val artifactType: String = "markdown",
        val filename: String? = null,
        val content: String,
    ) : RichVisualBlock()
}

data class CitationItem(
    val index: Int,
    val title: String,
    val url: String,
    val snippet: String = "",
)

data class PendingInterrupt(
    val interruptId: String,
    val jobId: String,
    val reason: String,
    val message: String,
)

data class ResearchTurn(
    val id: String,
    val query: String,
    val effort: EffortOption,
    val answerText: String = "",
    val reasoningText: String = "",
    val activeStep: String? = null,
    val plan: ResearchPlanUi? = null,
    val subagents: List<SubagentStatusItem> = emptyList(),
    val researchSteps: List<String> = emptyList(),
    val visualBlocks: List<RichVisualBlock> = emptyList(),
    val a2uiSurfaces: List<A2UISurfaceState> = emptyList(),
    val citations: List<CitationItem> = emptyList(),
    val pendingInterrupt: PendingInterrupt? = null,
    val agenticDigest: String? = null,
    val isStreaming: Boolean = false,
    val error: String? = null,
)

// --- Direct Web Search (/api/web-searches) ---
@Serializable
data class WebSearchResultItem(
    val rank: Int = 0,
    val title: String = "",
    val url: String = "",
    val domain: String = "",
    val snippet: String = "",
    val summary: String = "",
    val publishedDate: String? = null,
    val engines: List<String> = emptyList(),
)

@Serializable
data class WebSearchResponse(
    val query: String = "",
    val overview: String? = null,
    val results: List<WebSearchResultItem> = emptyList(),
    val suggestions: List<String> = emptyList(),
    val page: Int = 1,
    val totalReturned: Int = 0,
    val durationMs: Long = 0,
    val reranked: Boolean = false,
    val summarized: Boolean = false,
)

// --- Library (/api/chats) ---
@Serializable
data class ChatSummary(
    val id: String,
    val title: String = "Untitled",
    val createdAt: String = "",
    val sources: List<String> = emptyList(),
)

@Serializable
data class ChatListResponse(
    val chats: List<ChatSummary> = emptyList(),
)

data class LoadedChatMessage(
    val messageId: String,
    val query: String,
    val answerText: String,
    val reasoningText: String = "",
    val status: String,
    val plan: ResearchPlanUi? = null,
    val subagents: List<SubagentStatusItem> = emptyList(),
    val researchSteps: List<String> = emptyList(),
    val visualBlocks: List<RichVisualBlock> = emptyList(),
    val citations: List<CitationItem>,
    val agenticDigest: String? = null,
)

data class LoadedChatDetail(
    val sources: List<String> = emptyList(),
    val mcpServerIds: List<String> = emptyList(),
    val messages: List<LoadedChatMessage> = emptyList(),
)

// --- External MCP Servers (/api/mcp-servers) ---
@Serializable
data class McpServerItem(
    val id: String,
    val name: String,
    val scope: String = "global_optional",
    val enabled: Boolean = true,
    val effectiveDefault: Boolean = false,
)

@Serializable
data class McpServersResponse(
    val servers: List<McpServerItem> = emptyList(),
)

// --- Research KB (/api/collections, /api/documents) ---
@Serializable
data class RagCollection(
    val id: String,
    val slug: String = "",
    val name: String = "",
    val description: String = "",
    val visibility: String = "private",
    val documentCount: Int = 0,
)

@Serializable
data class RagDocument(
    val id: String,
    val title: String = "",
    val sourceUrl: String? = null,
    val sourceType: String = "",
    val wordCount: Int = 0,
    val updatedAt: String = "",
)

@Serializable
data class RagSearchHit(
    val documentId: String = "",
    val title: String = "",
    val sourceUrl: String? = null,
    val snippet: String = "",
    val score: Double = 0.0,
)

data class ConnectionTestResult(
    val ok: Boolean,
    val message: String,
    val agUiVersion: String? = null,
    val a2uiVersion: String? = null,
    val presetModes: List<String> = emptyList(),
)

data class AppUpdateInfo(
    val latestVersion: String,
    val downloadUrl: String,
    val releaseUrl: String,
    val releaseNotes: String = "",
)

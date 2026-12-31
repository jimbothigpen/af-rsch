package com.afrsch.android.data

import com.afrsch.android.BuildConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit

sealed class AgUiStreamEvent {
    data class RunStarted(val threadId: String, val runId: String) : AgUiStreamEvent()
    data class StepStarted(val stepName: String) : AgUiStreamEvent()
    data class StepFinished(val stepName: String) : AgUiStreamEvent()
    data class ReasoningDelta(val delta: String) : AgUiStreamEvent()
    data class TextDelta(val delta: String) : AgUiStreamEvent()
    data class SubagentStarted(val id: String, val name: String, val description: String) : AgUiStreamEvent()
    data class SubagentFinished(val id: String, val summary: String?) : AgUiStreamEvent()
    data class SubagentError(val id: String, val message: String) : AgUiStreamEvent()
    data class PlanUpdated(val plan: ResearchPlanUi) : AgUiStreamEvent()
    data class SubagentBoardUpdated(val subagents: List<SubagentStatusItem>) : AgUiStreamEvent()
    data class VisualBlockReceived(val block: RichVisualBlock) : AgUiStreamEvent()
    data class A2UISurfaceReceived(val surface: A2UISurfaceState) : AgUiStreamEvent()
    data class CitationsReceived(val citations: List<CitationItem>) : AgUiStreamEvent()
    data class RunInterrupted(val interrupt: PendingInterrupt) : AgUiStreamEvent()
    data class RunFinished(val outcomeType: String) : AgUiStreamEvent()
    data class RunError(val message: String) : AgUiStreamEvent()
}

class AfRschClient(private val settings: SettingsStore) {
    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
        coerceInputValues = true
    }

    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    private val restClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(90, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .build()

    // Long-lived SSE client: zero read timeout so 20+ min Deep Research streams stay open
    private val sseClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private fun baseUrl(): String {
        val url = settings.serverUrl
        require(url.isNotBlank()) { "Server URL is not configured. Open Settings first." }
        return url
    }

    private fun Request.Builder.withAuth(): Request.Builder {
        val key = settings.apiKey
        if (key.isNotBlank()) {
            header("Authorization", "Bearer $key")
        }
        return this
    }

    suspend fun testConnection(): ConnectionTestResult = withContext(Dispatchers.IO) {
        try {
            val base = baseUrl()
            val healthReq = Request.Builder().url("$base/api/health").get().build()
            restClient.newCall(healthReq).execute().use { resp ->
                if (!resp.isSuccessful) {
                    return@withContext ConnectionTestResult(
                        ok = false,
                        message = "Health check failed (HTTP ${resp.code})",
                    )
                }
            }

            val capReq = Request.Builder().url("$base/api/ag-ui").withAuth().get().build()
            restClient.newCall(capReq).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    return@withContext ConnectionTestResult(
                        ok = false,
                        message = "AG-UI discovery failed (HTTP ${resp.code}): ${body.take(120)}",
                    )
                }
                val obj = json.parseToJsonElement(body).jsonObject
                val proto = obj["protocolVersion"]?.jsonPrimitive?.contentOrNull ?: "1.0"
                val a2uiVer = obj["a2ui"]?.jsonObject?.get("version")?.jsonPrimitive?.contentOrNull
                val presets = obj["presetModes"]?.jsonArray?.mapNotNull {
                    it.jsonPrimitive.contentOrNull
                }.orEmpty()

                ConnectionTestResult(
                    ok = true,
                    message = "Connected to af-rsch (AG-UI v$proto${if (a2uiVer != null) " + A2UI v$a2uiVer" else ""})",
                    agUiVersion = proto,
                    a2uiVersion = a2uiVer,
                    presetModes = presets,
                )
            }
        } catch (e: Exception) {
            ConnectionTestResult(ok = false, message = e.message ?: "Connection failed")
        }
    }

    /**
     * Streams a research turn over AG-UI v1.0 (`POST /api/ag-ui`) with A2UI v0.8
     * declarative surfaces enabled. Supports both fresh turns and HITL Plan Approval
     * `resume` payloads.
     */
    fun streamAgUiRun(
        threadId: String,
        runId: String,
        historyMessages: List<Pair<String, String>>,
        query: String,
        effort: EffortOption,
        thinkingLevel: ThinkingLevelOption,
        sources: List<String>,
        mcpServerIds: List<String> = emptyList(),
        reviewPlanFirst: Boolean,
        disableTimeouts: Boolean,
        resumeInterruptId: String? = null,
        resumeApproved: Boolean = true,
    ): Flow<AgUiStreamEvent> = callbackFlow {
        val base = try {
            baseUrl()
        } catch (e: Exception) {
            trySend(AgUiStreamEvent.RunError(e.message ?: "Server URL missing"))
            close()
            return@callbackFlow
        }

        val payload = buildJsonObject {
            put("threadId", threadId)
            put("runId", runId)
            put("messages", buildJsonArray {
                for ((role, content) in historyMessages) {
                    add(buildJsonObject {
                        put("id", UUID.randomUUID().toString())
                        put("role", role)
                        put("content", content)
                    })
                }
                if (resumeInterruptId == null) {
                    add(buildJsonObject {
                        put("id", UUID.randomUUID().toString())
                        put("role", "user")
                        put("content", query)
                    })
                }
            })
            put("tools", buildJsonArray {})
            put("context", buildJsonArray {})
            put("forwardedProps", buildJsonObject {
                put("effort", effort.wire)
                put("thinkingLevel", thinkingLevel.wire)
                val effectiveSources = if (mcpServerIds.isNotEmpty() && !sources.contains("mcp")) {
                    sources + "mcp"
                } else {
                    sources
                }
                put("sources", buildJsonArray { effectiveSources.forEach { add(JsonPrimitive(it)) } })
                put("mcpServerIds", buildJsonArray { mcpServerIds.forEach { add(JsonPrimitive(it)) } })
                put("reviewPlanFirst", reviewPlanFirst)
                put("disableTimeouts", disableTimeouts)
                put("a2ui", true)
                put("systemInstructions", settings.measurementUnits.directive)
            })
            if (resumeInterruptId != null) {
                put("resume", buildJsonArray {
                    add(buildJsonObject {
                        put("interruptId", resumeInterruptId)
                        put("status", if (resumeApproved) "resolved" else "cancelled")
                        put("payload", buildJsonObject {
                            put("approved", resumeApproved)
                        })
                    })
                })
            }
        }

        val req = Request.Builder()
            .url("$base/api/ag-ui")
            .withAuth()
            .header("Accept", "text/event-stream")
            .header("X-A2UI", "true")
            .post(payload.toString().toRequestBody(jsonMedia))
            .build()

        val factory = EventSources.createFactory(sseClient)
        val listener = object : EventSourceListener() {
            override fun onEvent(
                eventSource: EventSource,
                id: String?,
                type: String?,
                data: String,
            ) {
                if (data.isBlank()) return
                try {
                    val obj = json.parseToJsonElement(data).jsonObject
                    val evType = obj["type"]?.jsonPrimitive?.contentOrNull ?: return
                    when (evType) {
                        "RUN_STARTED" -> trySend(
                            AgUiStreamEvent.RunStarted(
                                obj["threadId"]?.jsonPrimitive?.contentOrNull ?: threadId,
                                obj["runId"]?.jsonPrimitive?.contentOrNull ?: runId,
                            ),
                        )

                        "STEP_STARTED" -> {
                            val name = obj["stepName"]?.jsonPrimitive?.contentOrNull ?: "working"
                            trySend(AgUiStreamEvent.StepStarted(name))
                        }

                        "STEP_FINISHED" -> {
                            val name = obj["stepName"]?.jsonPrimitive?.contentOrNull ?: ""
                            trySend(AgUiStreamEvent.StepFinished(name))
                        }

                        "REASONING_MESSAGE_CONTENT" -> {
                            val delta = obj["delta"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            if (delta.isNotEmpty()) trySend(AgUiStreamEvent.ReasoningDelta(delta))
                        }

                        "TEXT_MESSAGE_CONTENT" -> {
                            val delta = obj["delta"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            if (delta.isNotEmpty()) trySend(AgUiStreamEvent.TextDelta(delta))
                        }

                        "SUBAGENT_STARTED" -> {
                            trySend(
                                AgUiStreamEvent.SubagentStarted(
                                    id = obj["subagentRunId"]?.jsonPrimitive?.contentOrNull ?: UUID.randomUUID().toString(),
                                    name = obj["name"]?.jsonPrimitive?.contentOrNull ?: "subagent",
                                    description = obj["description"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                                ),
                            )
                        }

                        "SUBAGENT_FINISHED" -> {
                            val subId = obj["subagentRunId"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            val summary = obj["result"]?.jsonObject?.get("summary")?.jsonPrimitive?.contentOrNull
                            trySend(AgUiStreamEvent.SubagentFinished(subId, summary))
                        }

                        "SUBAGENT_ERROR" -> {
                            val subId = obj["subagentRunId"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            val msg = obj["message"]?.jsonPrimitive?.contentOrNull ?: "Subagent error"
                            trySend(AgUiStreamEvent.SubagentError(subId, msg))
                        }

                        "ACTIVITY_SNAPSHOT" -> {
                            val actType = obj["activityType"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            val content = obj["content"] as? JsonObject
                            if (content != null) {
                                when (actType) {
                                    "research_plan" -> parsePlanBlock(content)?.let {
                                        trySend(AgUiStreamEvent.PlanUpdated(it))
                                    }

                                    "subagent_board" -> {
                                        val subs = parseSubagentBoardBlock(content)
                                        if (subs.isNotEmpty()) {
                                            trySend(AgUiStreamEvent.SubagentBoardUpdated(subs))
                                        }
                                    }
                                }
                            }
                        }

                        "CUSTOM" -> {
                            val name = obj["name"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            val value = obj["value"]
                            if (name == "a2ui.messages" && value is JsonObject) {
                                parseA2UISurfaceEnvelope(value)?.let {
                                    trySend(AgUiStreamEvent.A2UISurfaceReceived(it))
                                }
                            } else if (name == "af_rsch.ui_block" && value is JsonObject) {
                                val blockId = value["id"]?.jsonPrimitive?.contentOrNull
                                    ?: UUID.randomUUID().toString()
                                parseRichVisualBlock(blockId, value)?.let {
                                    trySend(AgUiStreamEvent.VisualBlockReceived(it))
                                }
                            } else if (name == "af_rsch.sources" && value is JsonArray) {
                                val list = value.mapIndexedNotNull { idx, el ->
                                    val c = el as? JsonObject ?: return@mapIndexedNotNull null
                                    CitationItem(
                                        index = c["index"]?.jsonPrimitive?.intOrNull ?: (idx + 1),
                                        title = c["title"]?.jsonPrimitive?.contentOrNull ?: "Source",
                                        url = c["url"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                                        snippet = c["snippet"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                                    )
                                }
                                trySend(AgUiStreamEvent.CitationsReceived(list))
                            }
                        }

                        "RUN_FINISHED" -> {
                            val outcome = obj["outcome"] as? JsonObject
                            val outcomeType = outcome?.get("type")?.jsonPrimitive?.contentOrNull ?: "success"
                            if (outcomeType == "interrupt") {
                                val interrupts = outcome?.get("interrupts") as? JsonArray
                                val first = interrupts?.firstOrNull() as? JsonObject
                                if (first != null) {
                                    val intId = first["id"]?.jsonPrimitive?.contentOrNull.orEmpty()
                                    val jobId = first["metadata"]?.jsonObject?.get("jobId")?.jsonPrimitive?.contentOrNull
                                        ?: intId.removePrefix("plan_approval:")
                                    trySend(
                                        AgUiStreamEvent.RunInterrupted(
                                            PendingInterrupt(
                                                interruptId = intId,
                                                jobId = jobId,
                                                reason = first["reason"]?.jsonPrimitive?.contentOrNull ?: "plan_approval",
                                                message = first["message"]?.jsonPrimitive?.contentOrNull
                                                    ?: "Approve research plan to continue.",
                                            ),
                                        ),
                                    )
                                }
                            }
                            trySend(AgUiStreamEvent.RunFinished(outcomeType))
                            close()
                        }

                        "RUN_ERROR" -> {
                            val msg = obj["message"]?.jsonPrimitive?.contentOrNull ?: "Run failed"
                            trySend(AgUiStreamEvent.RunError(msg))
                            close()
                        }
                    }
                } catch (_: Throwable) {
                    // Ignore malformed individual frame
                }
            }

            override fun onClosed(eventSource: EventSource) {
                close()
            }

            override fun onFailure(
                eventSource: EventSource,
                t: Throwable?,
                response: Response?,
            ) {
                val msg = when {
                    response != null && !response.isSuccessful ->
                        "HTTP ${response.code}: ${response.body?.string()?.take(200) ?: response.message}"
                    else -> t?.message ?: "Stream connection closed"
                }
                trySend(AgUiStreamEvent.RunError(msg))
                close()
            }
        }

        val es = factory.newEventSource(req, listener)
        awaitClose { es.cancel() }
    }

    private fun parseA2UISurfaceEnvelope(envelope: JsonObject): A2UISurfaceState? {
        val surfaceId = envelope["surfaceId"]?.jsonPrimitive?.contentOrNull ?: return null
        val messages = envelope["messages"] as? JsonArray ?: return null
        val components = LinkedHashMap<String, JsonObject>()
        val dataModel = LinkedHashMap<String, String>()
        var rootId = "root"

        for (el in messages) {
            val m = el as? JsonObject ?: continue
            val su = m["surfaceUpdate"] as? JsonObject
            if (su != null) {
                val comps = su["components"] as? JsonArray
                comps?.forEach { ce ->
                    val node = ce as? JsonObject ?: return@forEach
                    val id = node["id"]?.jsonPrimitive?.contentOrNull ?: return@forEach
                    val comp = node["component"] as? JsonObject ?: return@forEach
                    components[id] = comp
                }
            }
            val dm = m["dataModelUpdate"] as? JsonObject
            if (dm != null) {
                val contents = dm["contents"] as? JsonArray
                contents?.forEach { de ->
                    val entry = de as? JsonObject ?: return@forEach
                    val key = entry["key"]?.jsonPrimitive?.contentOrNull ?: return@forEach
                    val v = entry["valueString"]?.jsonPrimitive?.contentOrNull
                        ?: entry["valueNumber"]?.jsonPrimitive?.contentOrNull
                        ?: entry["valueBoolean"]?.jsonPrimitive?.booleanOrNull?.toString()
                        ?: ""
                    dataModel[key] = v
                }
            }
            val br = m["beginRendering"] as? JsonObject
            if (br != null) {
                br["root"]?.jsonPrimitive?.contentOrNull?.let { rootId = it }
            }
        }
        if (components.isEmpty()) return null
        return A2UISurfaceState(
            surfaceId = surfaceId,
            root = rootId,
            components = components,
            dataModel = dataModel,
        )
    }

    suspend fun webSearch(
        query: String,
        limit: Int = 10,
        page: Int = 1,
        categories: List<String>? = null,
        timeRange: String? = null,
        rerank: Boolean = true,
        summarize: Boolean = true,
    ): WebSearchResponse = withContext(Dispatchers.IO) {
        val payload = buildJsonObject {
            put("query", query)
            put("limit", limit)
            put("page", page)
            if (!categories.isNullOrEmpty()) {
                put("categories", buildJsonArray { categories.forEach { add(JsonPrimitive(it)) } })
            }
            if (!timeRange.isNullOrBlank()) put("timeRange", timeRange)
            put("rerank", rerank)
            put("summarize", summarize)
        }
        val req = Request.Builder()
            .url("${baseUrl()}/api/web-searches")
            .withAuth()
            .post(payload.toString().toRequestBody(jsonMedia))
            .build()
        restClient.newCall(req).execute().use { resp ->
            val body = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                throw IllegalStateException("Web search failed (HTTP ${resp.code}): ${body.take(180)}")
            }
            json.decodeFromString<WebSearchResponse>(body)
        }
    }

    suspend fun listChats(): List<ChatSummary> = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url("${baseUrl()}/api/chats")
            .withAuth()
            .get()
            .build()
        restClient.newCall(req).execute().use { resp ->
            val body = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                throw IllegalStateException("Failed to load library (HTTP ${resp.code})")
            }
            json.decodeFromString<ChatListResponse>(body).chats
        }
    }

    suspend fun fetchMcpServers(): List<McpServerItem> = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url("${baseUrl()}/api/mcp-servers")
            .withAuth()
            .get()
            .build()
        restClient.newCall(req).execute().use { resp ->
            val body = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                throw IllegalStateException("Failed to load MCP servers (HTTP ${resp.code})")
            }
            json.decodeFromString<McpServersResponse>(body).servers.filter { it.enabled }
        }
    }

    suspend fun getChatDetail(chatId: String): LoadedChatDetail = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url("${baseUrl()}/api/chats/$chatId")
            .withAuth()
            .get()
            .build()
        restClient.newCall(req).execute().use { resp ->
            val body = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                throw IllegalStateException("Failed to load chat (HTTP ${resp.code})")
            }
            val root = json.parseToJsonElement(body).jsonObject
            val chatObj = root["chat"] as? JsonObject
            val sources = (chatObj?.get("sources") as? JsonArray)
                ?.mapNotNull { it.jsonPrimitive.contentOrNull }
                ?: emptyList()
            val mcpServerIds = (chatObj?.get("mcpServerIds") as? JsonArray)
                ?.mapNotNull { it.jsonPrimitive.contentOrNull }
                ?: emptyList()
            LoadedChatDetail(
                sources = sources,
                mcpServerIds = mcpServerIds,
                messages = parseChatMessagesJson(body),
            )
        }
    }

    suspend fun getChatMessages(chatId: String): List<LoadedChatMessage> =
        getChatDetail(chatId).messages

    internal fun parseChatMessagesJson(body: String): List<LoadedChatMessage> {
        val root = json.parseToJsonElement(body).jsonObject
        val msgs = root["messages"] as? JsonArray ?: return emptyList()
        return msgs.mapNotNull { el ->
            val m = el as? JsonObject ?: return@mapNotNull null
            val blocks = m["responseBlocks"] as? JsonArray ?: JsonArray(emptyList())
            val textBuilder = StringBuilder()
            val reasoningBuilder = StringBuilder()
            val researchSteps = mutableListOf<String>()
            val citations = mutableListOf<CitationItem>()
            var plan: ResearchPlanUi? = null
            var subagents: List<SubagentStatusItem> = emptyList()
            val visualBlocks = LinkedHashMap<String, RichVisualBlock>()

            for (bEl in blocks) {
                val b = bEl as? JsonObject ?: continue
                val bId = b["id"]?.jsonPrimitive?.contentOrNull ?: UUID.randomUUID().toString()
                val bType = b["type"]?.jsonPrimitive?.contentOrNull
                when (bType) {
                    "text" -> {
                        val raw = b["data"]?.jsonPrimitive?.contentOrNull.orEmpty()
                        if (raw.isNotEmpty()) {
                            val (cleanText, extractedThink) = extractThinkPreservingUiBlocks(raw)
                            if (extractedThink.isNotBlank()) {
                                if (reasoningBuilder.isNotEmpty()) reasoningBuilder.append("\n\n")
                                reasoningBuilder.append(extractedThink)
                            }
                            if (cleanText.isNotEmpty()) {
                                if (textBuilder.isNotEmpty()) textBuilder.append("\n\n")
                                textBuilder.append(cleanText)
                            }
                        }
                    }

                    "research" -> {
                        val dataObj = b["data"] as? JsonObject
                        val subSteps = dataObj?.get("subSteps") as? JsonArray
                        subSteps?.forEach { stepEl ->
                            val step = stepEl as? JsonObject ?: return@forEach
                            when (step["type"]?.jsonPrimitive?.contentOrNull) {
                                "reasoning" -> {
                                    val r = step["reasoning"]?.jsonPrimitive?.contentOrNull.orEmpty().trim()
                                    if (r.isNotEmpty()) {
                                        if (reasoningBuilder.isNotEmpty()) reasoningBuilder.append("\n\n")
                                        reasoningBuilder.append(r)
                                    }
                                }

                                "searching" -> {
                                    val queries = (step["searching"] as? JsonArray)
                                        ?.mapNotNull { it.jsonPrimitive.contentOrNull?.trim() }
                                        ?.filter { it.isNotEmpty() }
                                        .orEmpty()
                                    if (queries.isNotEmpty()) {
                                        researchSteps.add("Searched: ${queries.joinToString(" · ")}")
                                    }
                                }

                                "reading", "search_results" -> {
                                    val items = (step["reading"] as? JsonArray)
                                        ?.mapNotNull { chunkEl ->
                                            val meta = (chunkEl as? JsonObject)?.get("metadata") as? JsonObject
                                            meta?.get("title")?.jsonPrimitive?.contentOrNull?.trim()
                                                ?: meta?.get("url")?.jsonPrimitive?.contentOrNull?.trim()
                                        }
                                        ?.filter { it.isNotEmpty() }
                                        .orEmpty()
                                    if (items.isNotEmpty()) {
                                        val preview = items.take(3).joinToString(", ")
                                        val more = if (items.size > 3) " (+${items.size - 3} more)" else ""
                                        researchSteps.add("Read ${items.size} sources: $preview$more")
                                    }
                                }
                            }
                        }
                    }

                    "ui" -> {
                        val dataObj = b["data"] as? JsonObject ?: continue
                        when (dataObj["kind"]?.jsonPrimitive?.contentOrNull) {
                            "plan" -> parsePlanBlock(dataObj)?.let { plan = it }
                            "subagent_board" -> {
                                val parsed = parseSubagentBoardBlock(dataObj)
                                if (parsed.isNotEmpty()) subagents = parsed
                            }
                            else -> parseRichVisualBlock(bId, dataObj)?.let { visualBlocks[it.id] = it }
                        }
                    }

                    "source" -> {
                        val arr = b["data"] as? JsonArray
                        arr?.forEachIndexed { idx, sEl ->
                            val s = sEl as? JsonObject ?: return@forEachIndexed
                            val meta = s["metadata"] as? JsonObject
                            citations.add(
                                CitationItem(
                                    index = meta?.get("citationId")?.jsonPrimitive?.intOrNull
                                        ?: (citations.size + 1),
                                    title = meta?.get("title")?.jsonPrimitive?.contentOrNull
                                        ?: "Source ${idx + 1}",
                                    url = meta?.get("url")?.jsonPrimitive?.contentOrNull.orEmpty(),
                                    snippet = s["content"]?.jsonPrimitive?.contentOrNull?.take(220).orEmpty(),
                                ),
                            )
                        }
                    }
                }
            }

            // Promote any inline ```af-ui ... ``` fenced JSON blocks into native RichVisualBlocks
            var finalAnswer = textBuilder.toString()
            var afUiIdx = 1
            finalAnswer = AF_UI_FENCE_REGEX.replace(finalAnswer) { match ->
                val rawJson = match.groupValues[1].trim()
                try {
                    val obj = json.parseToJsonElement(rawJson).jsonObject
                    val genId = "inline_afui_${m["messageId"]?.jsonPrimitive?.contentOrNull ?: "m"}_$afUiIdx"
                    val parsed = parseRichVisualBlock(genId, obj)
                    if (parsed != null) {
                        visualBlocks[genId] = parsed
                        afUiIdx++
                        "<uiblock id=\"$genId\"></uiblock>"
                    } else {
                        match.value
                    }
                } catch (_: Throwable) {
                    match.value
                }
            }.replace(MULTI_NEWLINE_REGEX, "\n\n").trim()

            LoadedChatMessage(
                messageId = m["messageId"]?.jsonPrimitive?.contentOrNull ?: "",
                query = m["query"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                answerText = finalAnswer,
                reasoningText = reasoningBuilder.toString().trim(),
                status = m["status"]?.jsonPrimitive?.contentOrNull ?: "completed",
                plan = plan,
                subagents = subagents,
                researchSteps = researchSteps,
                visualBlocks = visualBlocks.values.toList(),
                citations = citations,
                agenticDigest = (m["agenticDigest"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() },
            )
        }
    }

    private fun extractThinkPreservingUiBlocks(raw: String): Pair<String, String> {
        val thoughts = mutableListOf<String>()
        val withoutThink = THINK_BLOCK_REGEX.replace(raw) { match ->
            val inner = match.groupValues[1].trim()
            if (inner.isNotEmpty()) thoughts.add(inner)
            ""
        }
        val cleaned = withoutThink
            .replace(MULTI_NEWLINE_REGEX, "\n\n")
            .trim()
        return cleaned to thoughts.joinToString("\n\n")
    }

    private fun formatSpecialistName(raw: String): String = when (raw) {
        "web_researcher" -> "Web Researcher"
        "academic_analyst" -> "Academic Analyst"
        "kb_and_mcp" -> "KB & MCP"
        "fact_verifier" -> "Fact Verifier"
        else -> raw.replace('_', ' ').split(' ').joinToString(" ") { part ->
            part.replaceFirstChar { if (it.isLowerCase()) it.titlecase() else it.toString() }
        }.ifBlank { "Subagent" }
    }

    private fun parsePlanBlock(obj: JsonObject): ResearchPlanUi? {
        val stepsArr = obj["steps"] as? JsonArray ?: JsonArray(emptyList())
        val steps = stepsArr.mapNotNull { el ->
            val s = el as? JsonObject ?: return@mapNotNull null
            val title = s["title"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
            ResearchPlanStepUi(
                id = s["id"]?.jsonPrimitive?.contentOrNull ?: UUID.randomUUID().toString(),
                title = title,
                specialist = s["specialist"]?.jsonPrimitive?.contentOrNull?.let(::formatSpecialistName),
                status = s["status"]?.jsonPrimitive?.contentOrNull ?: "pending",
                note = s["note"]?.jsonPrimitive?.contentOrNull,
            )
        }
        return ResearchPlanUi(
            jobId = obj["jobId"]?.jsonPrimitive?.contentOrNull ?: "",
            title = obj["title"]?.jsonPrimitive?.contentOrNull ?: "Research Plan",
            effort = obj["effort"]?.jsonPrimitive?.contentOrNull ?: "deep",
            status = obj["status"]?.jsonPrimitive?.contentOrNull ?: "running",
            awaitingApproval = obj["awaitingApproval"]?.jsonPrimitive?.booleanOrNull == true ||
                obj["status"]?.jsonPrimitive?.contentOrNull == "awaiting_approval",
            steps = steps,
        )
    }

    private fun parseSubagentBoardBlock(obj: JsonObject): List<SubagentStatusItem> {
        val arr = obj["subagents"] as? JsonArray ?: return emptyList()
        return arr.mapNotNull { el ->
            val sa = el as? JsonObject ?: return@mapNotNull null
            val specialistRaw = sa["specialist"]?.jsonPrimitive?.contentOrNull
                ?: sa["name"]?.jsonPrimitive?.contentOrNull
                ?: "subagent"
            val goal = sa["goal"]?.jsonPrimitive?.contentOrNull
                ?: sa["description"]?.jsonPrimitive?.contentOrNull
                ?: ""
            val activity = sa["currentActivity"]?.jsonPrimitive?.contentOrNull
            val desc = if (!activity.isNullOrBlank() && sa["status"]?.jsonPrimitive?.contentOrNull == "running") {
                if (goal.isNotBlank()) "$goal\n$activity" else activity
            } else {
                goal
            }
            SubagentStatusItem(
                id = sa["id"]?.jsonPrimitive?.contentOrNull ?: UUID.randomUUID().toString(),
                name = formatSpecialistName(specialistRaw),
                description = desc,
                status = sa["status"]?.jsonPrimitive?.contentOrNull ?: "queued",
                stepsUsed = sa["stepsUsed"]?.jsonPrimitive?.intOrNull ?: 0,
                maxSteps = sa["maxSteps"]?.jsonPrimitive?.intOrNull ?: 0,
                pagesRead = sa["pagesRead"]?.jsonPrimitive?.intOrNull ?: 0,
                summary = sa["summary"]?.jsonPrimitive?.contentOrNull,
                error = sa["error"]?.jsonPrimitive?.contentOrNull,
            )
        }
    }

    private fun parseRichVisualBlock(id: String, obj: JsonObject): RichVisualBlock? {
        val kind = obj["kind"]?.jsonPrimitive?.contentOrNull ?: return null
        val title = obj["title"]?.jsonPrimitive?.contentOrNull ?: "Visual"
        val subtitle = obj["subtitle"]?.jsonPrimitive?.contentOrNull
        return when (kind) {
            "comparison_table" -> {
                val colsArr = obj["columns"] as? JsonArray ?: return null
                val columns = colsArr.mapNotNull { ce ->
                    val c = ce as? JsonObject ?: return@mapNotNull null
                    val key = c["key"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
                    val label = c["label"]?.jsonPrimitive?.contentOrNull ?: key
                    key to label
                }
                val rowsArr = obj["rows"] as? JsonArray ?: JsonArray(emptyList())
                val rows = rowsArr.mapNotNull { re ->
                    val r = re as? JsonObject ?: return@mapNotNull null
                    r.entries.associate { (k, v) ->
                        k to ((v as? JsonPrimitive)?.contentOrNull ?: v.toString())
                    }
                }
                if (columns.isEmpty()) return null
                RichVisualBlock.ComparisonTable(
                    id = id,
                    title = title,
                    subtitle = subtitle,
                    columns = columns,
                    rows = rows,
                    highlightColumn = obj["highlightColumn"]?.jsonPrimitive?.contentOrNull,
                    footnote = obj["footnote"]?.jsonPrimitive?.contentOrNull,
                )
            }

            "chart" -> {
                val seriesArr = obj["series"] as? JsonArray ?: return null
                val series = seriesArr.mapNotNull { se ->
                    val s = se as? JsonObject ?: return@mapNotNull null
                    val sName = s["name"]?.jsonPrimitive?.contentOrNull ?: "Series"
                    val ptsArr = s["points"] as? JsonArray ?: return@mapNotNull null
                    val pts = ptsArr.mapNotNull { pe ->
                        val p = pe as? JsonObject ?: return@mapNotNull null
                        val lbl = p["label"]?.jsonPrimitive?.contentOrNull
                            ?: p["x"]?.jsonPrimitive?.contentOrNull
                            ?: return@mapNotNull null
                        val v = p["value"]?.jsonPrimitive?.doubleOrNull
                            ?: p["y"]?.jsonPrimitive?.doubleOrNull
                            ?: return@mapNotNull null
                        lbl to v
                    }
                    if (pts.isEmpty()) null else ChartSeriesUi(name = sName, points = pts)
                }
                if (series.isEmpty()) return null
                RichVisualBlock.Chart(
                    id = id,
                    title = title,
                    subtitle = subtitle,
                    chartType = obj["chartType"]?.jsonPrimitive?.contentOrNull ?: "bar",
                    unit = obj["unit"]?.jsonPrimitive?.contentOrNull,
                    series = series,
                )
            }

            "diagram" -> {
                val code = obj["code"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                if (code.isEmpty()) return null
                RichVisualBlock.Diagram(
                    id = id,
                    title = title,
                    subtitle = subtitle,
                    code = code,
                )
            }

            "artifact" -> {
                val content = obj["content"]?.jsonPrimitive?.contentOrNull.orEmpty()
                if (content.isBlank()) return null
                RichVisualBlock.Artifact(
                    id = id,
                    title = title,
                    artifactType = obj["artifactType"]?.jsonPrimitive?.contentOrNull ?: "markdown",
                    filename = obj["filename"]?.jsonPrimitive?.contentOrNull,
                    content = content,
                )
            }

            else -> null
        }
    }

    /**
     * Checks the public GitHub Releases API for a newer version of the Android APK.
     * Returns [AppUpdateInfo] when a newer version is available, or null when up-to-date.
     */
    suspend fun checkLatestRelease(): AppUpdateInfo? = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url("https://api.github.com/repos/jimbothigpen/af-rsch/releases/latest")
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "af-rsch-android/${BuildConfig.VERSION_NAME}")
            .get()
            .build()
        restClient.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) return@withContext null
            val body = resp.body?.string().orEmpty()
            val obj = json.parseToJsonElement(body).jsonObject
            val tag = obj["tag_name"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            val latestVer = tag.removePrefix("v").removePrefix("V")
            if (latestVer.isBlank()) return@withContext null
            if (!isVersionNewer(latestVer, BuildConfig.VERSION_NAME)) return@withContext null

            val assets = obj["assets"] as? JsonArray
            val apkUrl = assets
                ?.mapNotNull { it as? JsonObject }
                ?.firstOrNull { asset ->
                    val name = asset["name"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    name == "af-rsch-android.apk" || name.endsWith(".apk")
                }
                ?.get("browser_download_url")
                ?.jsonPrimitive
                ?.contentOrNull
                ?: if (settings.isConfigured()) {
                    "${settings.serverUrl}/api/downloads/android"
                } else {
                    "https://github.com/jimbothigpen/af-rsch/releases/latest/download/af-rsch-android.apk"
                }
            val releaseUrl = obj["html_url"]?.jsonPrimitive?.contentOrNull
                ?: "https://github.com/jimbothigpen/af-rsch/releases/latest"
            val notes = obj["body"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()

            AppUpdateInfo(
                latestVersion = latestVer,
                downloadUrl = apkUrl,
                releaseUrl = releaseUrl,
                releaseNotes = notes,
            )
        }
    }

    companion object {
        private val THINK_BLOCK_REGEX = Regex("<think>([\\s\\S]*?)</think>", RegexOption.IGNORE_CASE)
        private val AF_UI_FENCE_REGEX = Regex("```af-ui\\s*\\n([\\s\\S]*?)```", RegexOption.IGNORE_CASE)
        private val MULTI_NEWLINE_REGEX = Regex("\\n{3,}")

        internal fun isVersionNewer(remote: String, current: String): Boolean {
            val rParts = remote.split(".", "-", "_").mapNotNull { it.toIntOrNull() }
            val cParts = current.split(".", "-", "_").mapNotNull { it.toIntOrNull() }
            val maxLen = maxOf(rParts.size, cParts.size)
            for (i in 0 until maxLen) {
                val r = rParts.getOrElse(i) { 0 }
                val c = cParts.getOrElse(i) { 0 }
                if (r > c) return true
                if (r < c) return false
            }
            return false
        }
    }

    suspend fun deleteChat(chatId: String): Boolean = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url("${baseUrl()}/api/chats/$chatId")
            .withAuth()
            .delete()
            .build()
        restClient.newCall(req).execute().use { it.isSuccessful }
    }

    suspend fun listCollections(): List<RagCollection> = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url("${baseUrl()}/api/collections")
            .withAuth()
            .get()
            .build()
        restClient.newCall(req).execute().use { resp ->
            val body = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw IllegalStateException("HTTP ${resp.code}")
            val obj = json.parseToJsonElement(body).jsonObject
            val arr = obj["collections"] as? JsonArray ?: JsonArray(emptyList())
            arr.map { json.decodeFromJsonElement(RagCollection.serializer(), it) }
        }
    }

    suspend fun listDocuments(collectionId: String?): List<RagDocument> = withContext(Dispatchers.IO) {
        val suffix = if (!collectionId.isNullOrBlank()) "?collectionId=$collectionId" else ""
        val req = Request.Builder()
            .url("${baseUrl()}/api/documents$suffix")
            .withAuth()
            .get()
            .build()
        restClient.newCall(req).execute().use { resp ->
            val body = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw IllegalStateException("HTTP ${resp.code}")
            val obj = json.parseToJsonElement(body).jsonObject
            val arr = obj["documents"] as? JsonArray ?: JsonArray(emptyList())
            arr.map { json.decodeFromJsonElement(RagDocument.serializer(), it) }
        }
    }

    suspend fun searchKnowledge(query: String, collectionId: String? = null): List<RagSearchHit> =
        withContext(Dispatchers.IO) {
            val payload = buildJsonObject {
                put("query", query)
                put("topK", 10)
                if (!collectionId.isNullOrBlank()) put("collectionId", collectionId)
            }
            val req = Request.Builder()
                .url("${baseUrl()}/api/document-searches")
                .withAuth()
                .post(payload.toString().toRequestBody(jsonMedia))
                .build()
            restClient.newCall(req).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw IllegalStateException("HTTP ${resp.code}")
                val obj = json.parseToJsonElement(body).jsonObject
                val arr = (obj["results"] ?: obj["hits"]) as? JsonArray ?: JsonArray(emptyList())
                arr.mapNotNull { el ->
                    val h = el as? JsonObject ?: return@mapNotNull null
                    RagSearchHit(
                        documentId = h["documentId"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                        title = h["title"]?.jsonPrimitive?.contentOrNull
                            ?: h["documentTitle"]?.jsonPrimitive?.contentOrNull
                            ?: "Document",
                        sourceUrl = h["sourceUrl"]?.jsonPrimitive?.contentOrNull,
                        snippet = (h["content"] ?: h["snippet"])?.jsonPrimitive?.contentOrNull?.take(320).orEmpty(),
                        score = h["score"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
                    )
                }
            }
        }

    suspend fun crawlUrlToCollection(url: String, collectionId: String): Boolean =
        withContext(Dispatchers.IO) {
            val payload = buildJsonObject {
                put("url", url)
                put("collectionId", collectionId)
            }
            val req = Request.Builder()
                .url("${baseUrl()}/api/crawls")
                .withAuth()
                .post(payload.toString().toRequestBody(jsonMedia))
                .build()
            restClient.newCall(req).execute().use { it.isSuccessful }
        }

    /**
     * Uploads recorded audio to `POST /api/transcriptions` and returns transcribed text.
     */
    suspend fun transcribeAudio(file: File): String = withContext(Dispatchers.IO) {
        val body = MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addFormDataPart(
                "file",
                file.name,
                file.asRequestBody("audio/mp4".toMediaType()),
            )
            .build()
        val req = Request.Builder()
            .url("${baseUrl()}/api/transcriptions")
            .withAuth()
            .post(body)
            .build()
        restClient.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                throw IllegalStateException("STT failed (HTTP ${resp.code}): ${text.take(140)}")
            }
            val obj = json.parseToJsonElement(text).jsonObject
            obj["text"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
        }
    }

    /**
     * Requests server-side TTS synthesis via `POST /api/tts`.
     * Returns `Pair(audioBytes, contentType)` on success, or `null` when TTS is unavailable (503)
     * so the client can fall back seamlessly to Android's on-device TextToSpeech.
     */
    suspend fun synthesizeSpeech(text: String, voice: String? = null): Pair<ByteArray, String>? =
        withContext(Dispatchers.IO) {
            val payload = buildJsonObject {
                put("text", text.take(4000))
                if (!voice.isNullOrBlank()) put("voice", voice)
            }
            val req = Request.Builder()
                .url("${baseUrl()}/api/tts")
                .withAuth()
                .post(payload.toString().toRequestBody(jsonMedia))
                .build()
            restClient.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return@withContext null
                val bytes = resp.body?.bytes() ?: return@withContext null
                if (bytes.isEmpty()) return@withContext null
                val ct = resp.header("Content-Type") ?: "audio/mpeg"
                bytes to ct
            }
        }
}

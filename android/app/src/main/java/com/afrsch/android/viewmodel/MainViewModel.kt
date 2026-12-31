package com.afrsch.android.viewmodel

import android.Manifest
import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.afrsch.android.BuildConfig
import com.afrsch.android.R
import com.afrsch.android.audio.VoiceAudioHelper
import com.afrsch.android.data.A2UISurfaceState
import com.afrsch.android.data.AfRschClient
import com.afrsch.android.data.AgUiStreamEvent
import com.afrsch.android.data.AppUpdateInfo
import com.afrsch.android.data.ChatSummary
import com.afrsch.android.data.ConnectionTestResult
import com.afrsch.android.data.EffortOption
import com.afrsch.android.data.McpServerItem
import com.afrsch.android.data.MeasurementUnits
import com.afrsch.android.data.RagCollection
import com.afrsch.android.data.RagDocument
import com.afrsch.android.data.RagSearchHit
import com.afrsch.android.data.ResearchTurn
import com.afrsch.android.data.RichVisualBlock
import com.afrsch.android.data.SettingsStore
import com.afrsch.android.data.SubagentStatusItem
import com.afrsch.android.data.ThemeMode
import com.afrsch.android.data.ThinkingLevelOption
import com.afrsch.android.data.WebSearchResponse
import com.afrsch.android.service.ResearchForegroundService
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.util.UUID

enum class AppTab(val label: String) {
    RESEARCH("Research"),
    SEARCH("Search"),
    LIBRARY("Library"),
    KNOWLEDGE("Knowledge"),
    SETTINGS("Settings"),
}

data class NavHistoryEntry(
    val tab: AppTab,
    val threadId: String? = null,
    val turns: List<ResearchTurn>? = null,
)

data class MainUiState(
    val activeTab: AppTab = AppTab.RESEARCH,
    val navBackStack: List<NavHistoryEntry> = emptyList(),
    val themeMode: ThemeMode = ThemeMode.SYSTEM,
    val measurementUnits: MeasurementUnits = MeasurementUnits.AUTO,
    val serverUrl: String = "",
    val apiKey: String = "",
    val isConfigured: Boolean = false,
    val connectionTest: ConnectionTestResult? = null,
    val testingConnection: Boolean = false,

    // App Updates
    val availableUpdate: AppUpdateInfo? = null,
    val updateBannerDismissed: Boolean = false,
    val checkingUpdate: Boolean = false,
    val updateStatusMessage: String? = null,

    // Research (AG-UI + A2UI)
    val threadId: String = UUID.randomUUID().toString().replace("-", ""),
    val turns: List<ResearchTurn> = emptyList(),
    val queryDraft: String = "",
    val selectedEffort: EffortOption = EffortOption.AUTO,
    val selectedThinkingLevel: ThinkingLevelOption = ThinkingLevelOption.AUTO,
    val selectedSources: Set<String> = setOf("web"),
    val mcpServers: List<McpServerItem> = emptyList(),
    val selectedMcpServerIds: Set<String> = emptySet(),
    val reviewPlanFirst: Boolean = false,
    val disableTimeouts: Boolean = false,
    val isResearching: Boolean = false,

    // Voice (STT + TTS)
    val isRecordingVoice: Boolean = false,
    val isTranscribingVoice: Boolean = false,
    val voiceStatusMessage: String? = null,
    val speakingId: String? = null,
    val ttsLoadingId: String? = null,

    // Direct Web Search
    val webSearchQuery: String = "",
    val webSearchLimit: Int = 10,
    val webSearchCategory: String = "all",
    val webSearchTimeRange: String = "",
    val webSearchSummarize: Boolean = true,
    val webSearchLoading: Boolean = false,
    val webSearchResult: WebSearchResponse? = null,
    val webSearchError: String? = null,

    // Library
    val chats: List<ChatSummary> = emptyList(),
    val libraryLoading: Boolean = false,
    val libraryError: String? = null,

    // Knowledge Base
    val collections: List<RagCollection> = emptyList(),
    val selectedCollectionId: String? = null,
    val documents: List<RagDocument> = emptyList(),
    val kbSearchQuery: String = "",
    val kbHits: List<RagSearchHit> = emptyList(),
    val kbLoading: Boolean = false,
    val kbStatusMessage: String? = null,
) {
    val canGoBack: Boolean get() = navBackStack.isNotEmpty()
}

class MainViewModel(application: Application) : AndroidViewModel(application) {
    private val settings = SettingsStore(application)
    private val client = AfRschClient(settings)
    private val voiceHelper = VoiceAudioHelper(application)

    private val _uiState = MutableStateFlow(
        MainUiState(
            activeTab = if (settings.isConfigured()) AppTab.RESEARCH else AppTab.SETTINGS,
            themeMode = settings.themeMode,
            measurementUnits = settings.measurementUnits,
            serverUrl = settings.serverUrl,
            apiKey = settings.apiKey,
            isConfigured = settings.isConfigured(),
            selectedEffort = settings.defaultEffort,
            selectedThinkingLevel = settings.thinkingLevel,
            webSearchLimit = settings.webSearchLimit,
        ),
    )
    val uiState: StateFlow<MainUiState> = _uiState.asStateFlow()

    private var activeRunJob: Job? = null

    init {
        checkForUpdates(force = false)
        if (settings.isConfigured()) {
            refreshMcpServers(applyDefaultsIfEmpty = true)
        }
    }

    fun refreshMcpServers(applyDefaultsIfEmpty: Boolean = false) {
        if (!_uiState.value.isConfigured) return
        viewModelScope.launch {
            try {
                val list = client.fetchMcpServers()
                _uiState.update { state ->
                    val requiredIds = list.filter { it.scope == "global_required" }.map { it.id }.toSet()
                    val defaultIds = list
                        .filter { it.scope == "global_required" || it.effectiveDefault }
                        .map { it.id }
                        .toSet()
                    val nextSelected = if (applyDefaultsIfEmpty && state.turns.isEmpty() && state.selectedMcpServerIds.isEmpty()) {
                        defaultIds
                    } else {
                        (state.selectedMcpServerIds intersect list.map { it.id }.toSet()) + requiredIds
                    }
                    state.copy(
                        mcpServers = list,
                        selectedMcpServerIds = nextSelected,
                    )
                }
            } catch (_: Exception) {
                // Fail-open if server doesn't have MCP servers yet
            }
        }
    }

    private fun pushNavHistory(state: MainUiState): List<NavHistoryEntry> {
        val entry = if (state.activeTab == AppTab.RESEARCH) {
            NavHistoryEntry(
                tab = AppTab.RESEARCH,
                threadId = state.threadId,
                turns = state.turns,
            )
        } else {
            NavHistoryEntry(tab = state.activeTab)
        }
        val prev = state.navBackStack
        if (prev.lastOrNull() == entry) return prev
        return (prev + entry).takeLast(25)
    }

    fun selectTab(tab: AppTab) {
        _uiState.update { cur ->
            if (cur.activeTab == tab) return@update cur
            cur.copy(
                activeTab = tab,
                navBackStack = pushNavHistory(cur),
            )
        }
        if (tab == AppTab.LIBRARY && _uiState.value.isConfigured) {
            loadLibrary()
        } else if (tab == AppTab.KNOWLEDGE && _uiState.value.isConfigured) {
            loadKnowledge()
        }
    }

    fun navigateBack(): Boolean {
        val state = _uiState.value
        val prev = state.navBackStack.lastOrNull() ?: return false
        val remaining = state.navBackStack.dropLast(1)
        _uiState.update { cur ->
            cur.copy(
                activeTab = prev.tab,
                navBackStack = remaining,
                threadId = if (prev.tab == AppTab.RESEARCH && prev.threadId != null) prev.threadId else cur.threadId,
                turns = if (prev.tab == AppTab.RESEARCH && prev.turns != null) prev.turns else cur.turns,
            )
        }
        return true
    }

    fun checkForUpdates(force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!force && now - settings.lastUpdateCheckMs < 6 * 60 * 60 * 1000L) {
            return
        }
        if (force) {
            _uiState.update { it.copy(checkingUpdate = true, updateStatusMessage = null) }
        }
        viewModelScope.launch {
            try {
                val info = client.checkLatestRelease()
                settings.lastUpdateCheckMs = System.currentTimeMillis()
                if (info != null) {
                    val dismissed = !force && settings.dismissedUpdateVersion == info.latestVersion
                    _uiState.update {
                        it.copy(
                            availableUpdate = info,
                            updateBannerDismissed = dismissed,
                            checkingUpdate = false,
                            updateStatusMessage = "Update available: v${info.latestVersion}",
                        )
                    }
                    if (settings.notifiedUpdateVersion != info.latestVersion) {
                        settings.notifiedUpdateVersion = info.latestVersion
                        postUpdateNotification(info)
                    }
                } else {
                    _uiState.update {
                        it.copy(
                            availableUpdate = null,
                            checkingUpdate = false,
                            updateStatusMessage = if (force) "You're up to date (v${BuildConfig.VERSION_NAME})." else null,
                        )
                    }
                }
            } catch (e: Exception) {
                if (force) {
                    _uiState.update {
                        it.copy(
                            checkingUpdate = false,
                            updateStatusMessage = "Update check failed: ${e.message}",
                        )
                    }
                }
            }
        }
    }

    fun dismissUpdateBanner() {
        val ver = _uiState.value.availableUpdate?.latestVersion ?: return
        settings.dismissedUpdateVersion = ver
        _uiState.update { it.copy(updateBannerDismissed = true) }
    }

    private fun postUpdateNotification(info: AppUpdateInfo) {
        val app = getApplication<Application>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(app, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                return
            }
        }
        val nm = app.getSystemService(NotificationManager::class.java) ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(
                "af_rsch_updates",
                "App Updates",
                NotificationManager.IMPORTANCE_DEFAULT,
            )
            nm.createNotificationChannel(ch)
        }
        val dlIntent = Intent(Intent.ACTION_VIEW, Uri.parse(info.downloadUrl)).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val pi = PendingIntent.getActivity(
            app,
            4046,
            dlIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notif = NotificationCompat.Builder(app, "af_rsch_updates")
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle("af-rsch v${info.latestVersion} available")
            .setContentText("Tap to download the updated Android APK.")
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        nm.notify(4046, notif)
    }

    fun handleSharedText(shared: String) {
        val trimmed = shared.trim()
        if (trimmed.isEmpty()) return
        val looksLikeUrl = trimmed.startsWith("http://") || trimmed.startsWith("https://")
        _uiState.update {
            it.copy(
                activeTab = AppTab.RESEARCH,
                queryDraft = if (looksLikeUrl) "Analyze and summarize this link: $trimmed" else trimmed,
            )
        }
    }

    // --- Settings ---
    fun updateServerUrl(url: String) = _uiState.update { it.copy(serverUrl = url) }
    fun updateApiKey(key: String) = _uiState.update { it.copy(apiKey = key) }
    fun updateThemeMode(mode: ThemeMode) {
        settings.themeMode = mode
        _uiState.update { it.copy(themeMode = mode) }
    }

    fun setMeasurementUnits(units: MeasurementUnits) {
        settings.measurementUnits = units
        _uiState.update { it.copy(measurementUnits = units) }
    }

    fun saveSettingsAndTest() {
        val current = _uiState.value
        settings.serverUrl = current.serverUrl
        settings.apiKey = current.apiKey
        _uiState.update {
            it.copy(
                serverUrl = settings.serverUrl,
                apiKey = settings.apiKey,
                isConfigured = settings.isConfigured(),
                testingConnection = true,
                connectionTest = null,
            )
        }
        viewModelScope.launch {
            val result = client.testConnection()
            _uiState.update { it.copy(testingConnection = false, connectionTest = result) }
        }
    }

    // --- Research (AG-UI + A2UI) ---
    fun updateQueryDraft(q: String) = _uiState.update { it.copy(queryDraft = q) }
    fun setEffort(effort: EffortOption) {
        settings.defaultEffort = effort
        _uiState.update { it.copy(selectedEffort = effort) }
    }

    fun setThinkingLevel(level: ThinkingLevelOption) {
        settings.thinkingLevel = level
        _uiState.update { it.copy(selectedThinkingLevel = level) }
    }

    fun cycleThinkingLevel() {
        val entries = ThinkingLevelOption.entries
        val next = entries[(entries.indexOf(_uiState.value.selectedThinkingLevel) + 1) % entries.size]
        setThinkingLevel(next)
    }

    // --- Voice STT & TTS ---
    fun toggleVoiceRecording(forWebSearch: Boolean = false) {
        val state = _uiState.value
        if (state.isTranscribingVoice) return

        if (state.isRecordingVoice) {
            val audioFile = voiceHelper.stopRecording()
            _uiState.update {
                it.copy(
                    isRecordingVoice = false,
                    isTranscribingVoice = audioFile != null,
                    voiceStatusMessage = if (audioFile != null) "Transcribing audio…" else "No audio captured",
                )
            }
            if (audioFile != null) {
                viewModelScope.launch {
                    try {
                        val transcript = client.transcribeAudio(audioFile)
                        if (transcript.isNotBlank()) {
                            _uiState.update { cur ->
                                if (forWebSearch) {
                                    val combined = if (cur.webSearchQuery.isBlank()) transcript else "${cur.webSearchQuery.trim()} $transcript"
                                    cur.copy(
                                        webSearchQuery = combined,
                                        isTranscribingVoice = false,
                                        voiceStatusMessage = null,
                                    )
                                } else {
                                    val combined = if (cur.queryDraft.isBlank()) transcript else "${cur.queryDraft.trim()} $transcript"
                                    cur.copy(
                                        queryDraft = combined,
                                        isTranscribingVoice = false,
                                        voiceStatusMessage = null,
                                    )
                                }
                            }
                        } else {
                            _uiState.update {
                                it.copy(isTranscribingVoice = false, voiceStatusMessage = "No speech detected")
                            }
                        }
                    } catch (e: Exception) {
                        _uiState.update {
                            it.copy(isTranscribingVoice = false, voiceStatusMessage = e.message ?: "STT failed")
                        }
                    } finally {
                        audioFile.delete()
                    }
                }
            }
        } else {
            try {
                voiceHelper.stopPlayback()
                voiceHelper.startRecording()
                _uiState.update {
                    it.copy(
                        isRecordingVoice = true,
                        speakingId = null,
                        ttsLoadingId = null,
                        voiceStatusMessage = "Listening… tap mic again to stop",
                    )
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isRecordingVoice = false,
                        voiceStatusMessage = "Mic error: ${e.message}",
                    )
                }
            }
        }
    }

    fun toggleSpeak(id: String, rawText: String) {
        val state = _uiState.value
        if (state.speakingId == id || state.ttsLoadingId == id) {
            stopSpeaking()
            return
        }
        val clean = VoiceAudioHelper.sanitizeForSpeech(rawText)
        if (clean.isBlank()) return

        voiceHelper.stopPlayback()
        _uiState.update { it.copy(ttsLoadingId = id, speakingId = null, voiceStatusMessage = null) }

        viewModelScope.launch {
            try {
                val audio = if (state.isConfigured) {
                    try {
                        client.synthesizeSpeech(clean)
                    } catch (_: Throwable) {
                        null
                    }
                } else {
                    null
                }

                if (_uiState.value.ttsLoadingId != id) return@launch

                _uiState.update { it.copy(ttsLoadingId = null, speakingId = id) }
                val onDone = {
                    _uiState.update { cur -> if (cur.speakingId == id) cur.copy(speakingId = null) else cur }
                }

                if (audio != null) {
                    voiceHelper.playAudioBytes(audio.first, audio.second, onDone)
                } else {
                    voiceHelper.speakLocalFallback(clean, onDone)
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(ttsLoadingId = null, speakingId = null, voiceStatusMessage = "TTS error: ${e.message}")
                }
            }
        }
    }

    fun stopSpeaking() {
        voiceHelper.stopPlayback()
        _uiState.update { it.copy(speakingId = null, ttsLoadingId = null) }
    }

    override fun onCleared() {
        super.onCleared()
        voiceHelper.release()
    }

    fun toggleSource(source: String) {
        _uiState.update { state ->
            val next = state.selectedSources.toMutableSet()
            if (next.contains(source) && next.size > 1) next.remove(source) else next.add(source)
            state.copy(selectedSources = next)
        }
    }

    fun toggleMcpServer(serverId: String) {
        _uiState.update { state ->
            val srv = state.mcpServers.firstOrNull { it.id == serverId }
            if (srv?.scope == "global_required") return@update state
            val next = state.selectedMcpServerIds.toMutableSet()
            if (next.contains(serverId)) next.remove(serverId) else next.add(serverId)
            state.copy(selectedMcpServerIds = next)
        }
    }

    fun setReviewPlanFirst(enabled: Boolean) = _uiState.update { it.copy(reviewPlanFirst = enabled) }
    fun setDisableTimeouts(enabled: Boolean) = _uiState.update { it.copy(disableTimeouts = enabled) }

    fun startNewThread() {
        activeRunJob?.cancel()
        ResearchForegroundService.stop(getApplication())
        _uiState.update { state ->
            val defaultMcp = state.mcpServers
                .filter { it.scope == "global_required" || it.effectiveDefault }
                .map { it.id }
                .toSet()
            state.copy(
                threadId = UUID.randomUUID().toString().replace("-", ""),
                turns = emptyList(),
                selectedMcpServerIds = defaultMcp,
                isResearching = false,
            )
        }
    }

    fun handoffSearchToResearch(query: String) {
        _uiState.update { cur ->
            cur.copy(
                activeTab = AppTab.RESEARCH,
                navBackStack = if (cur.activeTab != AppTab.RESEARCH) pushNavHistory(cur) else cur.navBackStack,
                queryDraft = query,
            )
        }
    }

    fun sendResearchQuery(explicitQuery: String? = null) {
        val state = _uiState.value
        val query = (explicitQuery ?: state.queryDraft).trim()
        if (query.isEmpty() || state.isResearching) return
        if (!state.isConfigured) {
            _uiState.update { it.copy(activeTab = AppTab.SETTINGS) }
            return
        }

        val runId = UUID.randomUUID().toString().replace("-", "").take(16)
        val historyPairs = state.turns.flatMap { t ->
            buildList {
                add("user" to t.query)
                if (t.answerText.isNotBlank()) add("assistant" to t.answerText)
            }
        }
        val newTurn = ResearchTurn(
            id = runId,
            query = query,
            effort = state.selectedEffort,
            activeStep = "connecting",
            isStreaming = true,
        )

        _uiState.update {
            it.copy(
                queryDraft = "",
                turns = it.turns + newTurn,
                isResearching = true,
            )
        }

        runAgUiStream(
            threadId = state.threadId,
            runId = runId,
            turnId = runId,
            historyPairs = historyPairs,
            query = query,
            effort = state.selectedEffort,
            thinkingLevel = state.selectedThinkingLevel,
            sources = state.selectedSources.toList(),
            mcpServerIds = state.selectedMcpServerIds.toList(),
            reviewPlanFirst = state.reviewPlanFirst,
            disableTimeouts = state.disableTimeouts,
        )
    }

    fun handleA2UIAction(turnId: String, actionName: String, context: Map<String, String>) {
        if (actionName == "approve_plan" || actionName == "cancel_plan") {
            val state = _uiState.value
            val turn = state.turns.firstOrNull { it.id == turnId } ?: return
            val interruptId = turn.pendingInterrupt?.interruptId
                ?: context["jobId"]?.let { "plan_approval:$it" }
                ?: return
            val approved = actionName == "approve_plan" && context["approved"] != "false"
            resumePlanInterrupt(turnId, interruptId, approved)
        }
    }

    fun resumePlanInterrupt(turnId: String, interruptId: String, approved: Boolean) {
        val state = _uiState.value
        val turn = state.turns.firstOrNull { it.id == turnId } ?: return
        val resumeRunId = UUID.randomUUID().toString().replace("-", "").take(16)

        updateTurn(turnId) {
            it.copy(
                pendingInterrupt = null,
                isStreaming = true,
                activeStep = if (approved) "resuming" else "cancelling",
            )
        }
        _uiState.update { it.copy(isResearching = true) }

        runAgUiStream(
            threadId = state.threadId,
            runId = resumeRunId,
            turnId = turnId,
            historyPairs = emptyList(),
            query = turn.query,
            effort = turn.effort,
            thinkingLevel = state.selectedThinkingLevel,
            sources = state.selectedSources.toList(),
            mcpServerIds = state.selectedMcpServerIds.toList(),
            reviewPlanFirst = false,
            disableTimeouts = state.disableTimeouts,
            resumeInterruptId = interruptId,
            resumeApproved = approved,
        )
    }

    private fun runAgUiStream(
        threadId: String,
        runId: String,
        turnId: String,
        historyPairs: List<Pair<String, String>>,
        query: String,
        effort: EffortOption,
        thinkingLevel: ThinkingLevelOption,
        sources: List<String>,
        mcpServerIds: List<String> = emptyList(),
        reviewPlanFirst: Boolean,
        disableTimeouts: Boolean,
        resumeInterruptId: String? = null,
        resumeApproved: Boolean = true,
    ) {
        activeRunJob?.cancel()
        if (effort == EffortOption.DEEP || effort == EffortOption.QUALITY) {
            ResearchForegroundService.start(getApplication(), query)
        }

        activeRunJob = viewModelScope.launch {
            var sawTerminal = false
            var sawInterrupt = false
            try {
                client.streamAgUiRun(
                    threadId = threadId,
                    runId = runId,
                    historyMessages = historyPairs,
                    query = query,
                    effort = effort,
                    thinkingLevel = thinkingLevel,
                    sources = sources,
                    mcpServerIds = mcpServerIds,
                    reviewPlanFirst = reviewPlanFirst,
                    disableTimeouts = disableTimeouts,
                    resumeInterruptId = resumeInterruptId,
                    resumeApproved = resumeApproved,
                ).collect { ev ->
                    when (ev) {
                        is AgUiStreamEvent.RunStarted -> {
                            updateTurn(turnId) { it.copy(activeStep = "research", error = null) }
                        }

                        is AgUiStreamEvent.StepStarted -> {
                            updateTurn(turnId) { it.copy(activeStep = ev.stepName) }
                        }

                        is AgUiStreamEvent.StepFinished -> {
                            updateTurn(turnId) {
                                if (it.activeStep == ev.stepName) it.copy(activeStep = null) else it
                            }
                        }

                        is AgUiStreamEvent.ReasoningDelta -> {
                            updateTurn(turnId) { it.copy(reasoningText = it.reasoningText + ev.delta) }
                        }

                        is AgUiStreamEvent.TextDelta -> {
                            updateTurn(turnId) { it.copy(answerText = it.answerText + ev.delta) }
                        }

                        is AgUiStreamEvent.SubagentStarted -> {
                            updateTurn(turnId) { t ->
                                val next = t.subagents.filterNot { it.id == ev.id } +
                                    SubagentStatusItem(ev.id, ev.name, ev.description, "running")
                                t.copy(subagents = next)
                            }
                        }

                        is AgUiStreamEvent.SubagentFinished -> {
                            updateTurn(turnId) { t ->
                                val next = t.subagents.map {
                                    if (it.id == ev.id) it.copy(status = "completed", summary = ev.summary) else it
                                }
                                t.copy(subagents = next)
                            }
                        }

                        is AgUiStreamEvent.SubagentError -> {
                            updateTurn(turnId) { t ->
                                val next = t.subagents.map {
                                    if (it.id == ev.id) it.copy(status = "failed", error = ev.message) else it
                                }
                                t.copy(subagents = next)
                            }
                        }

                        is AgUiStreamEvent.PlanUpdated -> {
                            updateTurn(turnId) { it.copy(plan = ev.plan) }
                        }

                        is AgUiStreamEvent.SubagentBoardUpdated -> {
                            updateTurn(turnId) { it.copy(subagents = ev.subagents) }
                        }

                        is AgUiStreamEvent.VisualBlockReceived -> {
                            updateTurn(turnId) { t ->
                                t.copy(visualBlocks = upsertVisualBlock(t.visualBlocks, ev.block))
                            }
                        }

                        is AgUiStreamEvent.A2UISurfaceReceived -> {
                            updateTurn(turnId) { t ->
                                val next = upsertSurface(t.a2uiSurfaces, ev.surface)
                                t.copy(a2uiSurfaces = next)
                            }
                        }

                        is AgUiStreamEvent.CitationsReceived -> {
                            updateTurn(turnId) { it.copy(citations = ev.citations) }
                        }

                        is AgUiStreamEvent.RunInterrupted -> {
                            sawInterrupt = true
                            sawTerminal = true
                            updateTurn(turnId) {
                                it.copy(
                                    pendingInterrupt = ev.interrupt,
                                    activeStep = "awaiting_approval",
                                    isStreaming = false,
                                )
                            }
                        }

                        is AgUiStreamEvent.RunFinished -> {
                            sawTerminal = true
                            updateTurn(turnId) {
                                it.copy(
                                    isStreaming = false,
                                    activeStep = if (sawInterrupt) "awaiting_approval" else null,
                                )
                            }
                        }

                        is AgUiStreamEvent.RunError -> {
                            sawTerminal = true
                            updateTurn(turnId) {
                                it.copy(isStreaming = false, activeStep = null, error = ev.message)
                            }
                        }
                    }
                }
            } finally {
                // If network dropped mid-run without terminal event, try reconciling from /api/chats/{threadId}
                if (!sawTerminal) {
                    reconcileThreadFromServer(threadId, turnId)
                }
                _uiState.update { it.copy(isResearching = false) }
                if (!sawInterrupt && (effort == EffortOption.DEEP || effort == EffortOption.QUALITY)) {
                    ResearchForegroundService.notifyComplete(
                        getApplication(),
                        "af-rsch report ready",
                        query,
                    )
                } else {
                    ResearchForegroundService.stop(getApplication())
                }
            }
        }
    }

    private suspend fun reconcileThreadFromServer(threadId: String, turnId: String) {
        repeat(60) {
            delay(4000)
            try {
                val msgs = client.getChatMessages(threadId)
                val match = msgs.firstOrNull { it.messageId == turnId } ?: msgs.lastOrNull()
                if (match != null && match.status == "completed") {
                    updateTurn(turnId) {
                        it.copy(
                            answerText = match.answerText.ifBlank { it.answerText },
                            reasoningText = match.reasoningText.ifBlank { it.reasoningText },
                            plan = match.plan ?: it.plan,
                            subagents = if (match.subagents.isNotEmpty()) match.subagents else it.subagents,
                            researchSteps = if (match.researchSteps.isNotEmpty()) match.researchSteps else it.researchSteps,
                            visualBlocks = if (match.visualBlocks.isNotEmpty()) match.visualBlocks else it.visualBlocks,
                            citations = if (match.citations.isNotEmpty()) match.citations else it.citations,
                            agenticDigest = match.agenticDigest ?: it.agenticDigest,
                            isStreaming = false,
                            activeStep = null,
                            error = null,
                        )
                    }
                    return
                }
            } catch (_: Throwable) {}
        }
        updateTurn(turnId) { it.copy(isStreaming = false, activeStep = null) }
    }

    private fun upsertVisualBlock(
        existing: List<RichVisualBlock>,
        incoming: RichVisualBlock,
    ): List<RichVisualBlock> {
        val idx = existing.indexOfFirst { it.id == incoming.id }
        return if (idx >= 0) {
            existing.toMutableList().also { it[idx] = incoming }
        } else {
            existing + incoming
        }
    }

    private fun upsertSurface(
        existing: List<A2UISurfaceState>,
        incoming: A2UISurfaceState,
    ): List<A2UISurfaceState> {
        val idx = existing.indexOfFirst { it.surfaceId == incoming.surfaceId }
        return if (idx >= 0) {
            existing.toMutableList().also { it[idx] = incoming }
        } else {
            existing + incoming
        }
    }

    private fun updateTurn(turnId: String, transform: (ResearchTurn) -> ResearchTurn) {
        _uiState.update { state ->
            state.copy(
                turns = state.turns.map { if (it.id == turnId) transform(it) else it },
            )
        }
    }

    // --- Direct Web Search ---
    fun updateWebSearchQuery(q: String) = _uiState.update { it.copy(webSearchQuery = q) }
    fun setWebSearchLimit(lim: Int) {
        settings.webSearchLimit = lim
        _uiState.update { it.copy(webSearchLimit = lim) }
    }

    fun setWebSearchCategory(cat: String) = _uiState.update { it.copy(webSearchCategory = cat) }
    fun setWebSearchTimeRange(tr: String) = _uiState.update { it.copy(webSearchTimeRange = tr) }
    fun setWebSearchSummarize(sum: Boolean) = _uiState.update { it.copy(webSearchSummarize = sum) }

    fun executeWebSearch(page: Int = 1, overrideQuery: String? = null) {
        val state = _uiState.value
        val q = (overrideQuery ?: state.webSearchQuery).trim()
        if (q.isEmpty()) return
        if (!state.isConfigured) {
            _uiState.update { it.copy(activeTab = AppTab.SETTINGS) }
            return
        }
        _uiState.update {
            it.copy(
                webSearchQuery = q,
                webSearchLoading = true,
                webSearchError = null,
            )
        }
        val categories = when (state.webSearchCategory) {
            "it" -> listOf("it")
            "science" -> listOf("science")
            "files" -> listOf("files")
            else -> null
        }
        viewModelScope.launch {
            try {
                val res = client.webSearch(
                    query = q,
                    limit = state.webSearchLimit,
                    page = page,
                    categories = categories,
                    timeRange = state.webSearchTimeRange.ifBlank { null },
                    rerank = true,
                    summarize = state.webSearchSummarize,
                )
                _uiState.update { it.copy(webSearchLoading = false, webSearchResult = res) }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(webSearchLoading = false, webSearchError = e.message ?: "Search failed")
                }
            }
        }
    }

    // --- Library ---
    fun loadLibrary() {
        _uiState.update { it.copy(libraryLoading = true, libraryError = null) }
        viewModelScope.launch {
            try {
                val list = client.listChats()
                _uiState.update { it.copy(libraryLoading = false, chats = list) }
            } catch (e: Exception) {
                _uiState.update { it.copy(libraryLoading = false, libraryError = e.message) }
            }
        }
    }

    fun openChat(chatId: String) {
        viewModelScope.launch {
            try {
                val detail = client.getChatDetail(chatId)
                val loadedTurns = detail.messages.map { m ->
                    ResearchTurn(
                        id = m.messageId.ifBlank { UUID.randomUUID().toString() },
                        query = m.query,
                        effort = EffortOption.BALANCED,
                        answerText = m.answerText,
                        reasoningText = m.reasoningText,
                        plan = m.plan,
                        subagents = m.subagents,
                        researchSteps = m.researchSteps,
                        visualBlocks = m.visualBlocks,
                        citations = m.citations,
                        agenticDigest = m.agenticDigest,
                        isStreaming = false,
                    )
                }
                _uiState.update { cur ->
                    val requiredIds = cur.mcpServers
                        .filter { it.scope == "global_required" }
                        .map { it.id }
                        .toSet()
                    val restoredSources = detail.sources.filter { it != "mcp" }.toSet()
                    cur.copy(
                        navBackStack = pushNavHistory(cur),
                        threadId = chatId,
                        turns = loadedTurns,
                        selectedSources = if (restoredSources.isNotEmpty()) restoredSources else cur.selectedSources,
                        selectedMcpServerIds = detail.mcpServerIds.toSet() + requiredIds,
                        activeTab = AppTab.RESEARCH,
                    )
                }
            } catch (e: Exception) {
                _uiState.update { it.copy(libraryError = e.message) }
            }
        }
    }

    fun deleteChat(chatId: String) {
        viewModelScope.launch {
            if (client.deleteChat(chatId)) {
                _uiState.update { state -> state.copy(chats = state.chats.filterNot { it.id == chatId }) }
            }
        }
    }

    // --- Knowledge Base ---
    fun loadKnowledge(collectionId: String? = _uiState.value.selectedCollectionId) {
        _uiState.update { it.copy(kbLoading = true, kbStatusMessage = null) }
        viewModelScope.launch {
            try {
                val cols = client.listCollections()
                val docs = client.listDocuments(collectionId)
                _uiState.update {
                    it.copy(
                        kbLoading = false,
                        collections = cols,
                        selectedCollectionId = collectionId,
                        documents = docs,
                    )
                }
            } catch (e: Exception) {
                _uiState.update { it.copy(kbLoading = false, kbStatusMessage = e.message) }
            }
        }
    }

    fun updateKbSearchQuery(q: String) = _uiState.update { it.copy(kbSearchQuery = q) }

    fun searchKnowledge() {
        val state = _uiState.value
        val q = state.kbSearchQuery.trim()
        if (q.isEmpty()) return
        _uiState.update { it.copy(kbLoading = true, kbStatusMessage = null) }
        viewModelScope.launch {
            try {
                val hits = client.searchKnowledge(q, state.selectedCollectionId)
                _uiState.update { it.copy(kbLoading = false, kbHits = hits) }
            } catch (e: Exception) {
                _uiState.update { it.copy(kbLoading = false, kbStatusMessage = e.message) }
            }
        }
    }

    fun crawlUrl(url: String, collectionId: String) {
        if (url.isBlank() || collectionId.isBlank()) return
        _uiState.update { it.copy(kbLoading = true, kbStatusMessage = "Crawling $url…") }
        viewModelScope.launch {
            try {
                val ok = client.crawlUrlToCollection(url.trim(), collectionId)
                _uiState.update {
                    it.copy(
                        kbLoading = false,
                        kbStatusMessage = if (ok) "Saved URL to collection." else "Crawl failed.",
                    )
                }
                if (ok) loadKnowledge(collectionId)
            } catch (e: Exception) {
                _uiState.update { it.copy(kbLoading = false, kbStatusMessage = e.message) }
            }
        }
    }
}

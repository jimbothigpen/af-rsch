package com.afrsch.android

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Book
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.FolderCopy
import androidx.compose.material.icons.outlined.Public
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.SystemUpdate
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.NavigationDrawerItem
import androidx.compose.material3.NavigationDrawerItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.afrsch.android.ui.screens.KnowledgeScreen
import com.afrsch.android.ui.screens.LibraryScreen
import com.afrsch.android.ui.screens.ResearchScreen
import com.afrsch.android.ui.screens.SearchScreen
import com.afrsch.android.ui.screens.SettingsScreen
import com.afrsch.android.ui.theme.AfRschTheme
import com.afrsch.android.viewmodel.AppTab
import com.afrsch.android.viewmodel.MainViewModel
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val viewModel: MainViewModel by viewModels()

    private var pendingVoiceTargetWebSearch: Boolean = false

    private val requestNotificationPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { /* optional */ }

    private val requestAudioPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            viewModel.toggleVoiceRecording(forWebSearch = pendingVoiceTargetWebSearch)
        }
    }

    private fun handleVoiceMicTap(forWebSearch: Boolean) {
        if (viewModel.uiState.value.isRecordingVoice) {
            viewModel.toggleVoiceRecording(forWebSearch = forWebSearch)
            return
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
            == PackageManager.PERMISSION_GRANTED
        ) {
            viewModel.toggleVoiceRecording(forWebSearch = forWebSearch)
        } else {
            pendingVoiceTargetWebSearch = forWebSearch
            requestAudioPermission.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(
                    this,
                    Manifest.permission.POST_NOTIFICATIONS,
                ) != PackageManager.PERMISSION_GRANTED
            ) {
                requestNotificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }

        handleShareIntent(intent)

        setContent {
            val state by viewModel.uiState.collectAsState()
            val drawerState = rememberDrawerState(initialValue = DrawerValue.Closed)
            val scope = rememberCoroutineScope()

            // Close navigation drawer first on swipe-back
            BackHandler(enabled = drawerState.isOpen) {
                scope.launch { drawerState.close() }
            }

            // Navigate back through in-app history until back at opening screen, then allow exit
            BackHandler(enabled = !drawerState.isOpen && state.canGoBack) {
                viewModel.navigateBack()
            }

            val openDrawer: () -> Unit = {
                scope.launch { drawerState.open() }
            }

            AfRschTheme(themeMode = state.themeMode) {
                ModalNavigationDrawer(
                    drawerState = drawerState,
                    drawerContent = {
                        ModalDrawerSheet(modifier = Modifier.width(280.dp)) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 20.dp, vertical = 20.dp),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = "af-rsch",
                                    style = MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.SemiBold),
                                    color = MaterialTheme.colorScheme.primary,
                                )
                                Text(
                                    text = "v${BuildConfig.VERSION_NAME} (build ${BuildConfig.VERSION_CODE})",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            HorizontalDivider(color = MaterialTheme.colorScheme.outline.copy(alpha = 0.4f))
                            Spacer(Modifier.height(8.dp))

                            AppTab.entries.forEach { tab ->
                                val icon = when (tab) {
                                    AppTab.RESEARCH -> Icons.Outlined.AutoAwesome
                                    AppTab.SEARCH -> Icons.Outlined.Public
                                    AppTab.LIBRARY -> Icons.Outlined.Book
                                    AppTab.KNOWLEDGE -> Icons.Outlined.FolderCopy
                                    AppTab.SETTINGS -> Icons.Outlined.Settings
                                }
                                NavigationDrawerItem(
                                    label = { Text(tab.label) },
                                    selected = state.activeTab == tab,
                                    onClick = {
                                        viewModel.selectTab(tab)
                                        scope.launch { drawerState.close() }
                                    },
                                    icon = { Icon(icon, contentDescription = tab.label) },
                                    modifier = Modifier.padding(NavigationDrawerItemDefaults.ItemPadding),
                                )
                            }

                            val upd = state.availableUpdate
                            if (upd != null) {
                                Spacer(Modifier.height(12.dp))
                                HorizontalDivider(color = MaterialTheme.colorScheme.outline.copy(alpha = 0.4f))
                                Spacer(Modifier.height(8.dp))
                                NavigationDrawerItem(
                                    label = { Text("Update to v${upd.latestVersion}") },
                                    selected = false,
                                    onClick = {
                                        scope.launch { drawerState.close() }
                                        openUrlInBrowser(upd.downloadUrl)
                                    },
                                    icon = {
                                        Icon(
                                            Icons.Outlined.SystemUpdate,
                                            contentDescription = "Download update",
                                            tint = MaterialTheme.colorScheme.primary,
                                        )
                                    },
                                    modifier = Modifier.padding(NavigationDrawerItemDefaults.ItemPadding),
                                )
                            }
                        }
                    },
                ) {
                    Scaffold(
                        modifier = Modifier.fillMaxSize(),
                    ) { innerPadding ->
                        Column(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(innerPadding)
                                .consumeWindowInsets(innerPadding)
                                .imePadding(),
                        ) {
                            val upd = state.availableUpdate
                            if (upd != null && !state.updateBannerDismissed) {
                                Surface(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 12.dp, vertical = 6.dp),
                                    shape = RoundedCornerShape(12.dp),
                                    color = MaterialTheme.colorScheme.primaryContainer,
                                ) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Row(
                                            modifier = Modifier.weight(1f),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Outlined.SystemUpdate,
                                                contentDescription = null,
                                                tint = MaterialTheme.colorScheme.primary,
                                                modifier = Modifier.size(18.dp),
                                            )
                                            Text(
                                                text = "Update v${upd.latestVersion} available",
                                                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                                color = MaterialTheme.colorScheme.onPrimaryContainer,
                                            )
                                        }
                                        TextButton(onClick = { openUrlInBrowser(upd.downloadUrl) }) {
                                            Text("Download", style = MaterialTheme.typography.labelMedium)
                                        }
                                        IconButton(
                                            onClick = { viewModel.dismissUpdateBanner() },
                                            modifier = Modifier.size(32.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Outlined.Close,
                                                contentDescription = "Dismiss update",
                                                modifier = Modifier.size(16.dp),
                                                tint = MaterialTheme.colorScheme.onPrimaryContainer,
                                            )
                                        }
                                    }
                                }
                            }

                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxWidth(),
                            ) {
                                when (state.activeTab) {
                                    AppTab.RESEARCH -> ResearchScreen(
                                        state = state,
                                        viewModel = viewModel,
                                        onOpenDrawer = openDrawer,
                                        onOpenUrl = ::openUrlInBrowser,
                                        onToggleMic = { handleVoiceMicTap(forWebSearch = false) },
                                    )

                                    AppTab.SEARCH -> SearchScreen(
                                        state = state,
                                        viewModel = viewModel,
                                        onOpenDrawer = openDrawer,
                                        onOpenUrl = ::openUrlInBrowser,
                                        onToggleMic = { handleVoiceMicTap(forWebSearch = true) },
                                    )

                                    AppTab.LIBRARY -> LibraryScreen(
                                        state = state,
                                        viewModel = viewModel,
                                        onOpenDrawer = openDrawer,
                                    )

                                    AppTab.KNOWLEDGE -> KnowledgeScreen(
                                        state = state,
                                        viewModel = viewModel,
                                        onOpenDrawer = openDrawer,
                                        onOpenUrl = ::openUrlInBrowser,
                                    )

                                    AppTab.SETTINGS -> SettingsScreen(
                                        state = state,
                                        viewModel = viewModel,
                                        onOpenDrawer = openDrawer,
                                        onOpenUrl = ::openUrlInBrowser,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleShareIntent(intent)
    }

    private fun handleShareIntent(intent: Intent?) {
        if (intent?.action == Intent.ACTION_SEND && intent.type == "text/plain") {
            val shared = intent.getStringExtra(Intent.EXTRA_TEXT)
            if (!shared.isNullOrBlank()) {
                viewModel.handleSharedText(shared)
            }
        }
    }

    private fun openUrlInBrowser(url: String) {
        val trimmed = url.trim()
        if (trimmed.isBlank()) return
        try {
            val uri = Uri.parse(trimmed)
            val intent = Intent(Intent.ACTION_VIEW, uri).apply {
                addCategory(Intent.CATEGORY_BROWSABLE)
            }
            startActivity(intent)
        } catch (_: Throwable) {
            try {
                CustomTabsIntent.Builder().build().launchUrl(this, Uri.parse(trimmed))
            } catch (_: Throwable) {}
        }
    }
}

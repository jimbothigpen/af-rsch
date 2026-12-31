package com.afrsch.android.ui.screens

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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.automirrored.outlined.VolumeUp
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Menu
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.Public
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Stop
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
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.afrsch.android.viewmodel.MainUiState
import com.afrsch.android.viewmodel.MainViewModel

@Composable
fun SearchScreen(
    state: MainUiState,
    viewModel: MainViewModel,
    onOpenDrawer: () -> Unit,
    onOpenUrl: (String) -> Unit,
    onToggleMic: () -> Unit,
) {
    Column(modifier = Modifier.fillMaxSize()) {
        // Header
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            IconButton(onClick = onOpenDrawer) {
                Icon(Icons.Outlined.Menu, contentDescription = "Open menu")
            }
            Icon(
                imageVector = Icons.Outlined.Public,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.primary,
            )
            Spacer(Modifier.size(4.dp))
            Column {
                Text(
                    text = "Web Search",
                    style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.SemiBold),
                )
                Text(
                    text = "Direct reranked results with optional brief summary",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outline.copy(alpha = 0.5f))

        // Search box & filters
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                OutlinedTextField(
                    value = state.webSearchQuery,
                    onValueChange = viewModel::updateWebSearchQuery,
                    modifier = Modifier.weight(1f),
                    placeholder = { Text("Search the web directly…") },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                )
                IconButton(
                    onClick = onToggleMic,
                    enabled = !state.isTranscribingVoice && !state.webSearchLoading,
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
                            contentDescription = "Voice search (STT)",
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                Button(
                    onClick = { viewModel.executeWebSearch(page = 1) },
                    enabled = state.webSearchQuery.isNotBlank() && !state.webSearchLoading,
                    shape = RoundedCornerShape(12.dp),
                ) {
                    if (state.webSearchLoading) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp,
                            color = MaterialTheme.colorScheme.onPrimary,
                        )
                    } else {
                        Icon(Icons.Outlined.Search, contentDescription = "Search")
                    }
                }
            }

            // Category + Result Count chips
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                listOf("all" to "All", "it" to "Tech", "science" to "Science", "files" to "Files").forEach { (k, lbl) ->
                    FilterChip(
                        selected = state.webSearchCategory == k,
                        onClick = {
                            viewModel.setWebSearchCategory(k)
                            if (state.webSearchQuery.isNotBlank()) viewModel.executeWebSearch(page = 1)
                        },
                        label = { Text(lbl, style = MaterialTheme.typography.labelSmall) },
                    )
                }
                listOf(5, 10, 15, 20, 30).forEach { count ->
                    FilterChip(
                        selected = state.webSearchLimit == count,
                        onClick = {
                            viewModel.setWebSearchLimit(count)
                            if (state.webSearchQuery.isNotBlank()) viewModel.executeWebSearch(page = 1)
                        },
                        label = { Text("$count", style = MaterialTheme.typography.labelSmall) },
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "Brief summary of results",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Switch(
                    checked = state.webSearchSummarize,
                    onCheckedChange = {
                        viewModel.setWebSearchSummarize(it)
                        if (state.webSearchQuery.isNotBlank()) viewModel.executeWebSearch(page = 1)
                    },
                )
            }
        }

        if (!state.webSearchError.isNullOrBlank()) {
            Text(
                text = state.webSearchError,
                modifier = Modifier.padding(horizontal = 16.dp),
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodySmall,
            )
        }

        val res = state.webSearchResult
        if (res != null) {
            LazyColumn(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                item {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "${res.totalReturned} results · ${if (res.reranked) "Reranked · " else ""}${
                                String.format("%.2fs", res.durationMs / 1000.0)
                            }",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        TextButton(onClick = { viewModel.handoffSearchToResearch(res.query) }) {
                            Icon(Icons.Outlined.AutoAwesome, contentDescription = null, modifier = Modifier.size(15.dp))
                            Spacer(Modifier.size(4.dp))
                            Text("Research with AI", style = MaterialTheme.typography.labelMedium)
                        }
                    }
                }

                if (!res.overview.isNullOrBlank()) {
                    item {
                        val overviewId = "ws_overview_${res.query}"
                        val speakingOverview = state.speakingId == overviewId
                        val loadingOverview = state.ttsLoadingId == overviewId
                        Card(
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(12.dp),
                            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer),
                        ) {
                            Column(
                                modifier = Modifier.padding(14.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        text = "Brief Summary",
                                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                        color = MaterialTheme.colorScheme.onPrimaryContainer,
                                    )
                                    IconButton(
                                        onClick = { viewModel.toggleSpeak(overviewId, res.overview) },
                                        modifier = Modifier.size(28.dp),
                                    ) {
                                        if (loadingOverview) {
                                            CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
                                        } else {
                                            Icon(
                                                imageVector = if (speakingOverview) Icons.Outlined.Stop else Icons.AutoMirrored.Outlined.VolumeUp,
                                                contentDescription = if (speakingOverview) "Stop audio" else "Listen to summary",
                                                modifier = Modifier.size(16.dp),
                                                tint = MaterialTheme.colorScheme.onPrimaryContainer,
                                            )
                                        }
                                    }
                                }
                                Text(
                                    text = res.overview,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onPrimaryContainer,
                                )
                            }
                        }
                    }
                }

                items(res.results, key = { "${it.rank}-${it.url}" }) { item ->
                    Card(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { onOpenUrl(item.url) },
                        shape = RoundedCornerShape(12.dp),
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.5f)),
                    ) {
                        Column(
                            modifier = Modifier.padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    text = "#${item.rank} · ${item.domain}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Icon(
                                    imageVector = Icons.AutoMirrored.Outlined.OpenInNew,
                                    contentDescription = null,
                                    modifier = Modifier.size(14.dp),
                                    tint = MaterialTheme.colorScheme.primary,
                                )
                            }
                            Text(
                                text = item.title,
                                style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                                color = MaterialTheme.colorScheme.primary,
                            )
                            val desc = item.summary.ifBlank { item.snippet }
                            if (desc.isNotBlank()) {
                                Text(
                                    text = desc,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurface,
                                )
                            }
                        }
                    }
                }

                item {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 8.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        OutlinedButton(
                            onClick = { viewModel.executeWebSearch(page = (res.page - 1).coerceAtLeast(1)) },
                            enabled = res.page > 1 && !state.webSearchLoading,
                        ) { Text("Previous") }
                        Text("Page ${res.page}", modifier = Modifier.align(Alignment.CenterVertically))
                        OutlinedButton(
                            onClick = { viewModel.executeWebSearch(page = res.page + 1) },
                            enabled = res.results.isNotEmpty() && !state.webSearchLoading,
                        ) { Text("Next") }
                    }
                }
            }
        }
    }
}

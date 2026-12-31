package com.afrsch.android.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.afrsch.android.data.A2UISurfaceState
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * Native Jetpack Compose renderer for A2UI v0.8 declarative UI surfaces
 * (`Card`, `Column`, `Row`, `Text`, `Divider`, `Button`) emitted by af-rsch
 * over AG-UI / A2A.
 */
@Composable
fun A2UISurfaceCard(
    surface: A2UISurfaceState,
    onAction: (actionName: String, context: Map<String, String>) -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(modifier = modifier.fillMaxWidth()) {
        RenderA2UINode(
            nodeId = surface.root,
            surface = surface,
            onAction = onAction,
            depth = 0,
        )
    }
}

@Composable
private fun RenderA2UINode(
    nodeId: String,
    surface: A2UISurfaceState,
    onAction: (actionName: String, context: Map<String, String>) -> Unit,
    depth: Int,
) {
    if (depth > 12) return
    val comp = surface.components[nodeId] ?: return

    when {
        comp.containsKey("Card") -> {
            val cardObj = comp["Card"]?.jsonObject ?: return
            val childId = cardObj["child"]?.jsonPrimitive?.contentOrNull
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                ),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.6f)),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (childId != null) {
                        RenderA2UINode(childId, surface, onAction, depth + 1)
                    }
                }
            }
        }

        comp.containsKey("Column") -> {
            val colObj = comp["Column"]?.jsonObject ?: return
            val children = extractChildIds(colObj)
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                children.forEach { cid ->
                    RenderA2UINode(cid, surface, onAction, depth + 1)
                }
            }
        }

        comp.containsKey("Row") -> {
            val rowObj = comp["Row"]?.jsonObject ?: return
            val children = extractChildIds(rowObj)
            val dist = rowObj["distribution"]?.jsonPrimitive?.contentOrNull
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = if (dist == "spaceBetween") {
                    Arrangement.SpaceBetween
                } else {
                    Arrangement.spacedBy(8.dp)
                },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                children.forEach { cid ->
                    RenderA2UINode(cid, surface, onAction, depth + 1)
                }
            }
        }

        comp.containsKey("Divider") -> {
            HorizontalDivider(
                modifier = Modifier.padding(vertical = 4.dp),
                color = MaterialTheme.colorScheme.outline.copy(alpha = 0.5f),
            )
        }

        comp.containsKey("Text") -> {
            val textObj = comp["Text"]?.jsonObject ?: return
            val literal = textObj["text"]?.jsonObject?.get("literalString")?.jsonPrimitive?.contentOrNull
                ?: textObj["text"]?.jsonPrimitive?.contentOrNull
                ?: ""
            val hint = textObj["usageHint"]?.jsonPrimitive?.contentOrNull ?: "body"
            val style = when (hint) {
                "h1" -> MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.SemiBold)
                "h2" -> MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold)
                "h3" -> MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold)
                "h4", "h5" -> MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold)
                "caption" -> MaterialTheme.typography.bodySmall
                else -> MaterialTheme.typography.bodyMedium
            }
            val color = if (hint == "caption") {
                MaterialTheme.colorScheme.onSurfaceVariant
            } else {
                MaterialTheme.colorScheme.onSurface
            }
            Text(text = literal, style = style, color = color)
        }

        comp.containsKey("Button") -> {
            val btnObj = comp["Button"]?.jsonObject ?: return
            val childId = btnObj["child"]?.jsonPrimitive?.contentOrNull
            val primary = btnObj["primary"]?.jsonPrimitive?.booleanOrNull ?: true
            val actionObj = btnObj["action"] as? JsonObject
            val actionName = actionObj?.get("name")?.jsonPrimitive?.contentOrNull ?: ""
            val ctxMap = LinkedHashMap<String, String>()
            val ctxArr = actionObj?.get("context") as? JsonArray
            ctxArr?.forEach { entryEl ->
                val entry = entryEl as? JsonObject ?: return@forEach
                val key = entry["key"]?.jsonPrimitive?.contentOrNull ?: return@forEach
                val valObj = entry["value"] as? JsonObject
                val v = valObj?.get("literalString")?.jsonPrimitive?.contentOrNull
                    ?: valObj?.get("literalBoolean")?.jsonPrimitive?.booleanOrNull?.toString()
                    ?: valObj?.get("literalNumber")?.jsonPrimitive?.contentOrNull
                    ?: ""
                ctxMap[key] = v
            }
            val labelText = childId?.let { cid ->
                surface.components[cid]?.get("Text")?.jsonObject?.get("text")
                    ?.jsonObject?.get("literalString")?.jsonPrimitive?.contentOrNull
            } ?: actionName.ifBlank { "Action" }

            if (primary) {
                Button(
                    onClick = { if (actionName.isNotBlank()) onAction(actionName, ctxMap) },
                    shape = RoundedCornerShape(10.dp),
                ) {
                    Text(labelText)
                }
            } else {
                OutlinedButton(
                    onClick = { if (actionName.isNotBlank()) onAction(actionName, ctxMap) },
                    shape = RoundedCornerShape(10.dp),
                ) {
                    Text(labelText)
                }
            }
        }
    }
}

private fun extractChildIds(container: JsonObject): List<String> {
    val children = container["children"] as? JsonObject ?: return emptyList()
    val explicit = children["explicitList"] as? JsonArray ?: return emptyList()
    return explicit.mapNotNull { it.jsonPrimitive.contentOrNull }
}

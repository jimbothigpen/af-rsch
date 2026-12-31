package com.afrsch.android.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import com.afrsch.android.data.ThemeMode

val Sky500 = Color(0xFF0EA5E9)
val Sky400 = Color(0xFF38BDF8)
val Sky600 = Color(0xFF0284C7)

private val DarkColors = darkColorScheme(
    primary = Sky500,
    onPrimary = Color.White,
    primaryContainer = Color(0xFF0C2D42),
    onPrimaryContainer = Sky400,
    secondary = Color(0xFF38BDF8),
    background = Color(0xFF0D1117),
    onBackground = Color(0xFFF0F6FC),
    surface = Color(0xFF161B22),
    onSurface = Color(0xFFF0F6FC),
    surfaceVariant = Color(0xFF21262D),
    onSurfaceVariant = Color(0xFFA8B3CF),
    outline = Color(0xFF30363D),
)

private val LightColors = lightColorScheme(
    primary = Sky500,
    onPrimary = Color.White,
    primaryContainer = Color(0xFFE0F2FE),
    onPrimaryContainer = Sky600,
    secondary = Sky600,
    background = Color(0xFFFFFFFF),
    onBackground = Color(0xFF0D1117),
    surface = Color(0xFFF6F8FA),
    onSurface = Color(0xFF0D1117),
    surfaceVariant = Color(0xFFE8EDF1),
    onSurfaceVariant = Color(0xFF4B5563),
    outline = Color(0xFFD0D7DE),
)

@Composable
fun AfRschTheme(
    themeMode: ThemeMode = ThemeMode.SYSTEM,
    content: @Composable () -> Unit,
) {
    val darkTheme = when (themeMode) {
        ThemeMode.DARK -> true
        ThemeMode.LIGHT -> false
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
    }
    MaterialTheme(
        colorScheme = if (darkTheme) DarkColors else LightColors,
        content = content,
    )
}

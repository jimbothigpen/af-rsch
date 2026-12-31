package com.afrsch.android.data

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

class SettingsStore(context: Context) {
    private val prefs: SharedPreferences = createSecurePrefs(context)

    private fun createSecurePrefs(context: Context): SharedPreferences {
        return try {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                context,
                "af_rsch_secure_prefs",
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            )
        } catch (_: Throwable) {
            context.getSharedPreferences("af_rsch_prefs", Context.MODE_PRIVATE)
        }
    }

    var serverUrl: String
        get() = (prefs.getString(KEY_SERVER_URL, "") ?: "").trim().trimEnd('/')
        set(value) {
            prefs.edit().putString(KEY_SERVER_URL, value.trim().trimEnd('/')).apply()
        }

    var apiKey: String
        get() = (prefs.getString(KEY_API_KEY, "") ?: "").trim()
        set(value) {
            prefs.edit().putString(KEY_API_KEY, value.trim()).apply()
        }

    var themeMode: ThemeMode
        get() {
            val raw = prefs.getString(KEY_THEME, ThemeMode.SYSTEM.wire)
            return ThemeMode.entries.firstOrNull { it.wire == raw } ?: ThemeMode.SYSTEM
        }
        set(value) {
            prefs.edit().putString(KEY_THEME, value.wire).apply()
        }

    var defaultEffort: EffortOption
        get() {
            val raw = prefs.getString(KEY_EFFORT, EffortOption.AUTO.wire)
            return EffortOption.entries.firstOrNull { it.wire == raw } ?: EffortOption.AUTO
        }
        set(value) {
            prefs.edit().putString(KEY_EFFORT, value.wire).apply()
        }

    var thinkingLevel: ThinkingLevelOption
        get() {
            val raw = prefs.getString(KEY_THINKING, ThinkingLevelOption.AUTO.wire)
            return ThinkingLevelOption.entries.firstOrNull { it.wire == raw } ?: ThinkingLevelOption.AUTO
        }
        set(value) {
            prefs.edit().putString(KEY_THINKING, value.wire).apply()
        }

    var measurementUnits: MeasurementUnits
        get() {
            val raw = prefs.getString(KEY_UNITS, MeasurementUnits.AUTO.wire)
            return MeasurementUnits.entries.firstOrNull { it.wire == raw } ?: MeasurementUnits.AUTO
        }
        set(value) {
            prefs.edit().putString(KEY_UNITS, value.wire).apply()
        }

    var webSearchLimit: Int
        get() = prefs.getInt(KEY_WS_LIMIT, 10).coerceIn(5, 30)
        set(value) {
            prefs.edit().putInt(KEY_WS_LIMIT, value.coerceIn(5, 30)).apply()
        }

    var dismissedUpdateVersion: String
        get() = prefs.getString(KEY_DISMISSED_UPDATE, "") ?: ""
        set(value) {
            prefs.edit().putString(KEY_DISMISSED_UPDATE, value).apply()
        }

    var notifiedUpdateVersion: String
        get() = prefs.getString(KEY_NOTIFIED_UPDATE, "") ?: ""
        set(value) {
            prefs.edit().putString(KEY_NOTIFIED_UPDATE, value).apply()
        }

    var lastUpdateCheckMs: Long
        get() = prefs.getLong(KEY_LAST_UPDATE_CHECK, 0L)
        set(value) {
            prefs.edit().putLong(KEY_LAST_UPDATE_CHECK, value).apply()
        }

    fun isConfigured(): Boolean = serverUrl.startsWith("http://") || serverUrl.startsWith("https://")

    companion object {
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_API_KEY = "api_key"
        private const val KEY_THEME = "theme_mode"
        private const val KEY_EFFORT = "default_effort"
        private const val KEY_THINKING = "thinking_level"
        private const val KEY_UNITS = "measurement_units"
        private const val KEY_WS_LIMIT = "web_search_limit"
        private const val KEY_DISMISSED_UPDATE = "dismissed_update_version"
        private const val KEY_NOTIFIED_UPDATE = "notified_update_version"
        private const val KEY_LAST_UPDATE_CHECK = "last_update_check_ms"
    }
}

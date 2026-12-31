package com.afrsch.android.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import com.afrsch.android.MainActivity

/**
 * Foreground service that keeps active Deep Research AG-UI streams alive when the user
 * switches apps or locks the phone, and posts a high-priority notification upon completion.
 */
class ResearchForegroundService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ensureChannels(this)
        when (intent?.action) {
            ACTION_START -> {
                val query = intent.getStringExtra(EXTRA_QUERY) ?: "Research in progress"
                val notification = buildOngoingNotification(query)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(
                        ONGOING_NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                    )
                } else {
                    startForeground(ONGOING_NOTIFICATION_ID, notification)
                }
            }

            ACTION_COMPLETE -> {
                val title = intent.getStringExtra(EXTRA_TITLE) ?: "Research ready"
                val body = intent.getStringExtra(EXTRA_QUERY) ?: "Tap to view your report."
                postCompletionNotification(this, title, body)
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }

            ACTION_STOP -> {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
        }
        return START_NOT_STICKY
    }

    private fun buildOngoingNotification(query: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pi = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_ONGOING)
            .setSmallIcon(android.R.drawable.ic_menu_search)
            .setContentTitle("af-rsch is researching…")
            .setContentText(query.take(100))
            .setOngoing(true)
            .setProgress(0, 0, true)
            .setContentIntent(pi)
            .build()
    }

    companion object {
        const val CHANNEL_ONGOING = "af_rsch_ongoing"
        const val CHANNEL_COMPLETE = "af_rsch_complete"
        const val ONGOING_NOTIFICATION_ID = 4101
        const val COMPLETE_NOTIFICATION_ID = 4102

        const val ACTION_START = "com.afrsch.android.action.START"
        const val ACTION_COMPLETE = "com.afrsch.android.action.COMPLETE"
        const val ACTION_STOP = "com.afrsch.android.action.STOP"
        const val EXTRA_QUERY = "extra_query"
        const val EXTRA_TITLE = "extra_title"

        fun ensureChannels(context: Context) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val nm = context.getSystemService(NotificationManager::class.java) ?: return
                nm.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_ONGOING,
                        "Active Research",
                        NotificationManager.IMPORTANCE_LOW,
                    ),
                )
                nm.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_COMPLETE,
                        "Completed Research",
                        NotificationManager.IMPORTANCE_HIGH,
                    ),
                )
            }
        }

        fun start(context: Context, query: String) {
            try {
                val intent = Intent(context, ResearchForegroundService::class.java).apply {
                    action = ACTION_START
                    putExtra(EXTRA_QUERY, query)
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } catch (_: Throwable) {
                // Non-fatal if background restriction blocks FGS
            }
        }

        fun notifyComplete(context: Context, title: String, query: String) {
            try {
                val intent = Intent(context, ResearchForegroundService::class.java).apply {
                    action = ACTION_COMPLETE
                    putExtra(EXTRA_TITLE, title)
                    putExtra(EXTRA_QUERY, query)
                }
                context.startService(intent)
            } catch (_: Throwable) {
                postCompletionNotification(context, title, query)
            }
        }

        fun stop(context: Context) {
            try {
                val intent = Intent(context, ResearchForegroundService::class.java).apply {
                    action = ACTION_STOP
                }
                context.startService(intent)
            } catch (_: Throwable) {}
        }

        private fun postCompletionNotification(context: Context, title: String, body: String) {
            try {
                ensureChannels(context)
                val openIntent = Intent(context, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                }
                val pi = PendingIntent.getActivity(
                    context,
                    1,
                    openIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                val n = NotificationCompat.Builder(context, CHANNEL_COMPLETE)
                    .setSmallIcon(android.R.drawable.ic_menu_info_details)
                    .setContentTitle(title)
                    .setContentText(body.take(120))
                    .setAutoCancel(true)
                    .setContentIntent(pi)
                    .build()
                val nm = context.getSystemService(NotificationManager::class.java)
                nm?.notify(COMPLETE_NOTIFICATION_ID, n)
            } catch (_: Throwable) {}
        }
    }
}

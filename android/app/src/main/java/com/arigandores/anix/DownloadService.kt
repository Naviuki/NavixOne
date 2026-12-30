package com.arigandores.anix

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

// Лёгкий Foreground Service для загрузок в фоне (dataSync): удерживает процесс живым, пока
// скачиваются серии в WebView, и сразу завершается после остановки/паузы очереди.
class DownloadService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopForegroundCompat()
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_START, ACTION_UPDATE -> {
                val text = intent.getStringExtra(EXTRA_TEXT).orEmpty().ifBlank { "Загрузка серий…" }
                ensureChannel(this)
                val note = buildNotification(this, text)
                if (intent.action == ACTION_START) {
                    try {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                            startForeground(NOTIF_ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
                        } else {
                            startForeground(NOTIF_ID, note)
                        }
                    } catch (_: Exception) {
                        // На Android 12+ при запуске из строгого фона система может запретить FGS
                        stopSelf()
                    }
                } else {
                    val nm = getSystemService(NotificationManager::class.java)
                    nm?.notify(NOTIF_ID, note)
                }
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        stopForegroundCompat()
        super.onDestroy()
    }

    @Suppress("DEPRECATION")
    private fun stopForegroundCompat() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) stopForeground(STOP_FOREGROUND_REMOVE)
            else stopForeground(true)
        } catch (_: Exception) {}
    }

    companion object {
        private const val CHANNEL_ID = "navix_downloads"
        private const val NOTIF_ID = 4201
        private const val ACTION_START = "com.arigandores.anix.DL_START"
        private const val ACTION_UPDATE = "com.arigandores.anix.DL_UPDATE"
        private const val ACTION_STOP = "com.arigandores.anix.DL_STOP"
        private const val EXTRA_TEXT = "text"

        @Volatile private var running = false

        fun setActive(ctx: Context, active: Boolean, text: String) {
            val appCtx = ctx.applicationContext
            if (!active) {
                if (!running) return
                running = false
                try {
                    appCtx.startService(Intent(appCtx, DownloadService::class.java).setAction(ACTION_STOP))
                } catch (_: Exception) {
                    try { appCtx.stopService(Intent(appCtx, DownloadService::class.java)) } catch (_: Exception) {}
                }
                return
            }
            val action = if (running) ACTION_UPDATE else ACTION_START
            running = true
            val intent = Intent(appCtx, DownloadService::class.java)
                .setAction(action)
                .putExtra(EXTRA_TEXT, text.take(160))
            try {
                if (action == ACTION_START && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    appCtx.startForegroundService(intent)
                } else {
                    appCtx.startService(intent)
                }
            } catch (_: Exception) {
                running = false
            }
        }

        private fun ensureChannel(ctx: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
            if (nm.getNotificationChannel(CHANNEL_ID) != null) return
            val ch = NotificationChannel(CHANNEL_ID, "Загрузки", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Прогресс скачивания серий для просмотра офлайн"
                setShowBadge(false)
            }
            nm.createNotificationChannel(ch)
        }

        @Suppress("DEPRECATION")
        private fun buildNotification(ctx: Context, text: String): Notification {
            val open = Intent(ctx, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
                (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0)
            val pi = PendingIntent.getActivity(ctx, 0, open, piFlags)
            val b = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) Notification.Builder(ctx, CHANNEL_ID)
            else Notification.Builder(ctx)
            return b.setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle("NavixOne — загрузки")
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(pi)
                .build()
        }
    }
}

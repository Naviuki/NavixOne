package com.arigandores.anix

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit

// Обновление приложения (как electron/updater.js на ПК): APK новой версии из релиза GitHub скачивается с прогрессом
// и ставится системным установщиком Android поверх — вход и настройки сохраняются. Что скачивать и когда — решает
// update.js (окно «Вышла новая версия»); события уходят в страницу через report(код JS)
class Updater(private val activity: Activity, private val report: (String) -> Unit) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build()
    private val updateDir get() = File(activity.cacheDir, "update")
    private val file get() = File(updateDir, "NavixOne-update.apk")
    private val partFile get() = File(updateDir, "NavixOne-update.apk.part")
    @Volatile private var call: Call? = null

    fun download(url: String) {
        call?.cancel()
        val c = http.newCall(Request.Builder().url(url).header("User-Agent", "NavixOneAndroid").build())
        call = c
        Thread {
            val part = partFile
            try {
                c.execute().use { r ->
                    if (!r.isSuccessful) throw IOException("HTTP ${r.code}")
                    val total = r.body.contentLength()
                    updateDir.mkdirs()
                    if (part.exists()) part.delete()
                    val t0 = System.currentTimeMillis()
                    var got = 0L
                    var lastSent = 0L
                    r.body.byteStream().use { inp ->
                        part.outputStream().use { out ->
                            val buf = ByteArray(64 * 1024)
                            while (true) {
                                val n = inp.read(buf)
                                if (n < 0) break
                                out.write(buf, 0, n)
                                got += n
                                val now = System.currentTimeMillis()
                                if (now - lastSent > 180) { lastSent = now; progress(got, total, t0) }
                            }
                        }
                    }
                    if (got < 100 * 1024 || (total > 0 && got != total)) {
                        throw IOException("Файл обновления скачался не полностью ($got / $total)")
                    }
                    // Проверяем сигнатуру ZIP/APK (PK\x03\x04) до запуска установщика
                    val magic = ByteArray(4)
                    part.inputStream().use { it.read(magic) }
                    if (magic[0] != 0x50.toByte() || magic[1] != 0x4B.toByte()) {
                        throw IOException("Скачанный файл не является корректным APK")
                    }
                    val target = file
                    if (target.exists()) target.delete()
                    if (!part.renameTo(target)) {
                        part.copyTo(target, overwrite = true)
                        part.delete()
                    }
                    progress(got, if (total > 0) total else got, t0)
                    report("__anixUpdateDone(${JSONObject().put("ok", true)})")
                }
            } catch (e: Exception) {
                try { if (part.exists()) part.delete() } catch (_: Exception) {}
                val r = JSONObject()
                    .put("ok", false)
                    .put("canceled", c.isCanceled())
                    .put("error", e.message ?: e.javaClass.simpleName)
                report("__anixUpdateDone($r)")
            } finally {
                if (call === c) call = null
            }
        }.start()
    }

    private fun progress(got: Long, total: Long, t0: Long) {
        val secs = (System.currentTimeMillis() - t0).coerceAtLeast(1) / 1000.0
        val p = JSONObject().put("percent", if (total > 0) got * 100.0 / total else 0.0)
            .put("transferred", got).put("total", total).put("speed", (got / secs).toLong())
        report("__anixUpdateProgress($p)")
    }

    fun cancel() { call?.cancel() }

    // Установка через PackageInstaller: проверяем разрешение «Установка неизвестных приложений», целостность APK
    // и запускаем системное окно обновления. Итог всегда возвращается в __anixUpdateInstalled.
    fun install() {
        val f = file
        if (!f.exists() || f.length() < 100 * 1024) {
            return report("__anixUpdateInstalled(${JSONObject().put("ok", false).put("error", "нет файла обновления")})")
        }
        if (Build.VERSION.SDK_INT >= 26 && !activity.packageManager.canRequestPackageInstalls()) {
            try {
                val permIntent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                activity.startActivity(permIntent)
            } catch (_: Exception) {}
            return report("__anixUpdateInstalled(${JSONObject().put("ok", false).put("error", "NEED_PERMISSION")})")
        }
        try {
            @Suppress("DEPRECATION")
            val archive = activity.packageManager.getPackageArchiveInfo(f.absolutePath, 0)
            if (archive == null) {
                f.delete()
                return report("__anixUpdateInstalled(${JSONObject().put("ok", false).put("error", "файл APK повреждён — скачайте обновление ещё раз")})")
            }
            if (archive.packageName != activity.packageName) {
                return report("__anixUpdateInstalled(${JSONObject().put("ok", false).put("error", "несовместимый пакет обновления (${archive.packageName})")})")
            }
        } catch (_: Exception) {}

        var sessionId = -1
        try {
            val pi = activity.packageManager.packageInstaller
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                setAppPackageName(activity.packageName)
                setSize(f.length())
                if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
            }
            sessionId = pi.createSession(params)
            val id = sessionId
            val action = "${activity.packageName}.UPDATE_STATUS.$id"
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(ctx: Context, i: Intent) {
                    val st = i.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
                    if (st == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                        @Suppress("DEPRECATION")
                        val confirm = if (Build.VERSION.SDK_INT >= 33) i.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                        else i.getParcelableExtra(Intent.EXTRA_INTENT)
                        if (confirm != null) {
                            try {
                                activity.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                                return
                            } catch (e: Exception) {
                                try { activity.unregisterReceiver(this) } catch (_: Exception) {}
                                report("__anixUpdateInstalled(${JSONObject().put("ok", false).put("error", e.message ?: "не удалось открыть окно установки")})")
                                return
                            }
                        }
                    }
                    try { activity.unregisterReceiver(this) } catch (_: Exception) {}
                    if (st == PackageInstaller.STATUS_SUCCESS) {
                        try { f.delete() } catch (_: Exception) {}
                    }
                    val msg = i.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: ""
                    val r = JSONObject().put("ok", st == PackageInstaller.STATUS_SUCCESS).put("error", msg)
                    report("__anixUpdateInstalled($r)")
                }
            }
            if (Build.VERSION.SDK_INT >= 33) activity.registerReceiver(receiver, IntentFilter(action), Context.RECEIVER_NOT_EXPORTED)
            else activity.registerReceiver(receiver, IntentFilter(action))

            pi.openSession(id).use { s ->
                s.openWrite("navixone.apk", 0, f.length()).use { out ->
                    f.inputStream().use { it.copyTo(out) }
                    s.fsync(out)
                }
                val intent = Intent(action).setPackage(activity.packageName)
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
                s.commit(PendingIntent.getBroadcast(activity, id, intent, flags).intentSender)
            }
        } catch (e: Exception) {
            if (sessionId >= 0) try { activity.packageManager.packageInstaller.abandonSession(sessionId) } catch (_: Exception) {}
            report("__anixUpdateInstalled(${JSONObject().put("ok", false).put("error", e.message ?: e.javaClass.simpleName)})")
        }
    }
}

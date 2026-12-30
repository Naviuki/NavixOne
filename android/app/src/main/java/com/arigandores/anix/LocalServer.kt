package com.arigandores.anix

import android.content.res.AssetManager
import android.util.Base64
import android.util.Log
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.Headers
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URLDecoder
import java.net.UnknownHostException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

// Локальный сервер приложения на 127.0.0.1 — то, что на ПК делает server/index.js, но только то, чего WebView не умеет:
//   /__relay — запрос куда угодно с любыми заголовками (User-Agent, Referer, Cookie, Sign) и без CORS;
//              через него ходят подпись и парсеры из server/, которые работают в WebView (android/web/shim.js)
//   /stream  — прокси медиа для <video> и hls.js (Range, Referer/UA/Cookie, перезапись m3u8), как handleStream
//   /social/google/* — вход через Google в системном браузере (как server/social.js: страница google-auth.html
//              в браузере отдаёт сюда Firebase idToken, приложение ждёт его)
//   остальное — фронтенд из assets/www
// Порт постоянный: localStorage (настройки, история, вход) привязан к адресу страницы вместе с портом
class LocalServer(private val assets: AssetManager, private val appVersion: String = "0") {
    private val lock = Any()
    @Volatile private var socket: ServerSocket = bind(0)
    @Volatile private var lastPort: Int = socket.localPort
    @Volatile private var running = false
    @Volatile private var stopped = false
    private val pool = Executors.newCachedThreadPool()
    private val staticCache = java.util.concurrent.ConcurrentHashMap<String, ByteArray>()
    val port: Int get() = lastPort
    @Volatile var googleConfig = "{}" // { apiKey, authDomain } — присылает shim.js (ключи из config.local.json)
    @Volatile var exportDir: java.io.File? = null
    @Volatile var onExportFile: ((java.io.File, String) -> Unit)? = null
    // /__relay — запрос куда угодно с любыми заголовками: сервер виден всем приложениям телефона, поэтому только с ключом,
    // который знает страница приложения (мост anixAndroid.relayKey); новый при каждом запуске
    val relayKey: String = Base64.encodeToString(ByteArray(24).also { java.security.SecureRandom().nextBytes(it) }, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)

    private val http = OkHttpClient.Builder()
        .dispatcher(Dispatcher().apply {
            maxRequests = 96
            maxRequestsPerHost = 24
        })
        .connectionPool(ConnectionPool(32, 5, TimeUnit.MINUTES))
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .build()
    private val noRedirects = http.newBuilder().followRedirects(false).followSslRedirects(false).build()
    // Узлы CDN (Kodik — p12/p13.solodcdn.com…) временами подвисают посреди сегмента: тишина дольше 12 с — обрываем,
    // hls.js повторит запрос (иначе ждал бы 30 с таймаута чтения, а видео стояло). Как STREAM_IDLE_MS в server/index.js
    private val streamHttp = http.newBuilder().readTimeout(12, TimeUnit.SECONDS).build()

    fun start() {
        synchronized(lock) {
            if (stopped || (running && !socket.isClosed)) return
            running = true
            val currentSocket = socket
            Thread({
                try {
                    while (!stopped && !currentSocket.isClosed) {
                        val s = try { currentSocket.accept() } catch (_: IOException) { break }
                        try { pool.execute { serve(s) } } catch (_: Exception) { try { s.close() } catch (_: IOException) {} }
                    }
                } finally {
                    synchronized(lock) {
                        if (socket === currentSocket) running = false
                    }
                }
            }, "anix-server").apply { isDaemon = true; start() }
        }
    }

    // Вызывается при возврате из фона (onResume): если Doze/система закрыли сокет — переподнимает сервер на том же порту
    fun ensureRunning(): Int {
        synchronized(lock) {
            if (stopped) return lastPort
            if (socket.isClosed || !running) {
                try { socket.close() } catch (_: IOException) {}
                val next = bind(lastPort)
                socket = next
                lastPort = next.localPort
                running = false
                start()
            }
            return lastPort
        }
    }

    fun stop() {
        synchronized(lock) {
            stopped = true
            running = false
            try { socket.close() } catch (_: IOException) {}
        }
        pool.shutdownNow()
    }

    private fun bind(preferPort: Int): ServerSocket {
        val candidates = if (preferPort > 0) listOf(preferPort) + PORTS.filter { it != preferPort } else PORTS.toList()
        for (p in candidates) {
            try {
                return ServerSocket().apply { reuseAddress = true; bind(java.net.InetSocketAddress(InetAddress.getByName("127.0.0.1"), p), 64) }
            } catch (_: IOException) { /* порт занят другим приложением — следующий */ }
        }
        return ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"))
    }

    private class Req(val method: String, val path: String, val proto: String, val query: Map<String, String>,
                      val headers: Map<String, String>, val body: ByteArray)

    private fun serve(s: Socket) {
        s.use {
            try {
                s.tcpNoDelay = true
                s.soTimeout = 30_000
                val input = BufferedInputStream(s.getInputStream(), 16 * 1024)
                val out = s.getOutputStream()
                var handled = 0
                while (!stopped && handled < 128) {
                    val req = try { readRequest(input, out) } catch (_: SocketTimeoutException) { null } ?: break
                    if (req.path == "/__export_handled") break
                    handled++
                    val wantsClose = req.headers["connection"]?.contains("close", ignoreCase = true) == true ||
                        req.proto.equals("HTTP/1.0", ignoreCase = true)
                    val keepAlive = !wantsClose && req.path != "/stream" && handled < 128
                    when (req.path) {
                        "/__ping" -> send(out, 200, "ok".toByteArray(), "text/plain", keepAlive = keepAlive)
                        "/__relay" -> if (req.headers["x-relay-key"] == relayKey) relay(req, out, keepAlive) else send(out, 403, "forbidden".toByteArray(), "text/plain", keepAlive = keepAlive)
                        "/stream" -> stream(req, out, s)
                        "/social/google/start" -> googleStart(out, keepAlive)
                        "/social/google/config" -> send(out, 200, googleConfig.toByteArray(), JSON_TYPE, keepAlive = keepAlive)
                        "/social/google/result" -> googleResult(req, out, keepAlive)
                        "/social/google/wait" -> googleWait(req, out, keepAlive)
                        else -> static(req, out, keepAlive)
                    }
                    out.flush()
                    if (!keepAlive) break
                }
            } catch (_: IOException) { /* клиент закрыл соединение */ }
            catch (e: Exception) { Log.e(TAG, "serve", e) }
        }
    }

    private fun decodeExportName(rawHeader: String?): String {
        val fallback = "episode.mp4"
        if (rawHeader.isNullOrBlank()) return fallback
        val decoded = try { URLDecoder.decode(rawHeader, "UTF-8") } catch (_: Exception) { rawHeader }
        val base = decoded.replace('\\', '/').substringAfterLast('/').replace("\u0000", "").replace("\r", "").replace("\n", "").trim()
        return if (base.isEmpty() || base == "." || base == "..") fallback else base.take(160)
    }

    private fun handleExportStream(input: InputStream, out: OutputStream, headers: Map<String, String>, proto: String): Req {
        val done = Req("POST", "/__export_handled", proto, emptyMap(), headers, ByteArray(0))
        if (headers["x-relay-key"] != relayKey) {
            send(out, 403, "forbidden".toByteArray(), "text/plain")
            out.flush()
            return done
        }
        val dir = exportDir
        val cb = onExportFile
        if (dir == null || cb == null) {
            send(out, 500, """{"ok":false,"error":"Export handler unavailable"}""".toByteArray(), JSON_TYPE)
            out.flush()
            return done
        }
        val name = decodeExportName(headers["x-export-name"])
        val maxBody = 2L * 1024L * 1024L * 1024L
        val isChunked = headers["transfer-encoding"]?.contains("chunked", ignoreCase = true) == true
        val contentLength = headers["content-length"]?.toLongOrNull()
        if (contentLength != null && (contentLength < 0L || contentLength > maxBody)) {
            send(out, if (contentLength < 0L) 400 else 413, """{"ok":false,"error":"Invalid size"}""".toByteArray(), JSON_TYPE)
            out.flush()
            return done
        }
        val tmp = java.io.File.createTempFile("navix-exp-", ".tmp", dir)
        var written = 0L
        try {
            tmp.outputStream().use { fos ->
                val buf = ByteArray(64 * 1024)
                if (isChunked) {
                    while (true) {
                        val sizeLine = buildString {
                            while (true) {
                                val c = input.read()
                                if (c < 0) break
                                if (c == '\n'.code) break
                                if (c != '\r'.code) append(c.toChar())
                            }
                        }.substringBefore(';').trim()
                        val sz = sizeLine.toIntOrNull(16) ?: throw IOException("bad chunk size")
                        if (sz == 0) break
                        var left = sz
                        while (left > 0) {
                            val n = input.read(buf, 0, minOf(buf.size, left))
                            if (n < 0) throw IOException("unexpected EOF")
                            written += n
                            if (written > maxBody) throw IOException("too large")
                            fos.write(buf, 0, n)
                            left -= n
                        }
                        input.read(); input.read() // trailing CRLF
                    }
                } else {
                    val target = contentLength ?: Long.MAX_VALUE
                    while (written < target) {
                        val want = minOf(buf.size.toLong(), target - written).toInt()
                        val n = input.read(buf, 0, want)
                        if (n < 0) break
                        written += n
                        if (written > maxBody) throw IOException("too large")
                        fos.write(buf, 0, n)
                    }
                }
            }
            if (written <= 0L) {
                tmp.delete()
                send(out, 400, """{"ok":false,"error":"Empty export body"}""".toByteArray(), JSON_TYPE)
                out.flush()
                return done
            }
            cb(tmp, name)
            send(out, 200, """{"ok":true,"pending":true}""".toByteArray(), JSON_TYPE)
            out.flush()
        } catch (e: Exception) {
            tmp.delete()
            send(out, 500, """{"ok":false,"error":"Upload failed"}""".toByteArray(), JSON_TYPE)
            out.flush()
        }
        return done
    }

    private fun readRequest(input: InputStream, out: OutputStream): Req? {
        val head = ByteArrayOutputStream()
        var last4 = 0
        while (true) {
            val b = input.read()
            if (b < 0) return null
            head.write(b)
            last4 = (last4 shl 8) or b
            if (last4 == 0x0D0A0D0A) break
            if (head.size() > 256 * 1024) return null
        }
        val lines = head.toString("UTF-8").split("\r\n")
        val parts = lines[0].split(" ")
        if (parts.size < 2) return null
        val proto = parts.getOrNull(2) ?: "HTTP/1.1"
        val headers = HashMap<String, String>()
        for (line in lines.drop(1)) {
            val i = line.indexOf(':')
            if (i > 0) headers[line.substring(0, i).trim().lowercase()] = line.substring(i + 1).trim()
        }
        val targetPre = parts[1].substringBefore('?')
        val pathPre = try { URLDecoder.decode(targetPre, "UTF-8") } catch (_: IllegalArgumentException) { return null }
        if (parts[0].equals("POST", ignoreCase = true) && pathPre == "/__export") {
            return handleExportStream(input, out, headers, proto)
        }
        val len = headers["content-length"]?.toIntOrNull() ?: 0
        if (len < 0 || len > 16 * 1024 * 1024) return null
        val body = ByteArray(len)
        var off = 0
        while (off < len) {
            val n = input.read(body, off, len - off)
            if (n < 0) return null
            off += n
        }
        val target = parts[1]
        val q = target.indexOf('?')
        val rawPath = if (q >= 0) target.substring(0, q) else target
        val path = try { URLDecoder.decode(rawPath, "UTF-8") } catch (_: IllegalArgumentException) { return null }
        val query = HashMap<String, String>()
        if (q >= 0) for (pair in target.substring(q + 1).split('&')) {
            if (pair.isEmpty()) continue
            val e = pair.indexOf('=')
            val k = if (e >= 0) pair.substring(0, e) else pair
            val v = if (e >= 0) pair.substring(e + 1) else ""
            try { query[URLDecoder.decode(k, "UTF-8")] = URLDecoder.decode(v, "UTF-8") }
            catch (_: IllegalArgumentException) { /* ignore malformed query pair */ }
        }
        return Req(parts[0], path, proto, query, headers, body)
    }

    private fun writeHead(out: OutputStream, status: Int, headers: List<Pair<String, String>>, keepAlive: Boolean = false) {
        val sb = StringBuilder("HTTP/1.1 ").append(status).append(' ').append(reason(status)).append("\r\n")
        for ((k, v) in headers) sb.append(k).append(": ").append(v.replace("\r", "").replace("\n", "")).append("\r\n")
        if (keepAlive) sb.append("Connection: keep-alive\r\nKeep-Alive: timeout=30, max=128\r\n\r\n")
        else sb.append("Connection: close\r\n\r\n")
        out.write(sb.toString().toByteArray(Charsets.UTF_8))
    }

    private fun send(out: OutputStream, status: Int, body: ByteArray, type: String, extra: List<Pair<String, String>> = emptyList(), cacheControl: String = "no-store", keepAlive: Boolean = false) {
        writeHead(out, status, listOf("Content-Type" to type, "Content-Length" to body.size.toString(), "Cache-Control" to cacheControl) + extra, keepAlive)
        out.write(body)
    }

    // ---------- /__relay ----------
    // Заголовок X-Relay — base64(JSON { url, method, headers, follow }), тело запроса — как есть.
    // Ответ: статус 200, тело ответа как есть, настоящие статус/адрес/заголовки — в X-Relay-*;
    // сетевая ошибка — 599 с { error, code } (shim.js превращает в TypeError, как fetch)
    private fun relay(req: Req, out: OutputStream, keepAlive: Boolean) {
        val meta = try {
            JSONObject(String(Base64.decode(req.headers["x-relay"] ?: "", Base64.DEFAULT), Charsets.UTF_8))
        } catch (_: Exception) {
            return send(out, 400, "invalid relay header".toByteArray(), "text/plain", keepAlive = keepAlive)
        }
        val method = meta.optString("method", "GET").uppercase()
        val hdrs = Headers.Builder()
        meta.optJSONObject("headers")?.let { h -> for (k in h.keys()) hdrs.add(k, h.getString(k)) }
        val hasBody = method != "GET" && method != "HEAD"
        val type = hdrs["Content-Type"]?.toMediaTypeOrNull()
        val targetUrl = meta.optString("url", "")
        val parsedUrl = targetUrl.toHttpUrlOrNull()
        if (parsedUrl == null || (parsedUrl.scheme != "http" && parsedUrl.scheme != "https")) {
            return send(out, 400, "invalid url".toByteArray(), "text/plain", keepAlive = keepAlive)
        }
        val rb = try {
            Request.Builder().url(parsedUrl).headers(hdrs.build())
                .method(method, if (hasBody) req.body.toRequestBody(type) else null)
                .build()
        } catch (_: IllegalArgumentException) {
            return send(out, 400, "invalid request".toByteArray(), "text/plain", keepAlive = keepAlive)
        }
        val client = if (meta.optBoolean("follow", true)) http else noRedirects
        try {
            client.newCall(rb).execute().use { r ->
                val list = JSONArray()
                for ((k, v) in r.headers) list.put(JSONArray().put(k.lowercase()).put(v))
                val body = r.body.bytes()
                // сбои бекенда — в logcat (adb logcat -s AnixServer): адрес без параметров, код и начало ответа; ни
                // запрос, ни заголовки (там токены) не пишутся
                if (r.code >= 500) Log.w(TAG, "relay $method ${rb.url.newBuilder().query(null).build()} → ${r.code} ${String(body, 0, minOf(body.size, 300), Charsets.UTF_8).replace(Regex("\\s+"), " ")}")
                val b64 = Base64.encodeToString(list.toString().toByteArray(Charsets.UTF_8), Base64.NO_WRAP)
                send(out, 200, body, "application/octet-stream", listOf(
                    "X-Relay-Status" to r.code.toString(),
                    "X-Relay-Url" to r.request.url.toString(),
                    "X-Relay-Headers" to b64,
                ), keepAlive = keepAlive)
            }
        } catch (e: IOException) {
            val code = when (e) {
                is UnknownHostException -> "ENOTFOUND"
                is SocketTimeoutException -> "UND_ERR_CONNECT_TIMEOUT"
                is java.net.ConnectException -> "ECONNREFUSED"
                else -> e.javaClass.simpleName
            }
            Log.w(TAG, "relay $method ${rb.url.newBuilder().query(null).build()} failed: $code ${e.message}")
            val err = JSONObject().put("error", e.message ?: code).put("code", code)
            send(out, 599, err.toString().toByteArray(), "application/json; charset=utf-8", keepAlive = keepAlive)
        }
    }

    // ---------- /stream ----------
    private fun streamUrl(u: String, referer: String, ua: String, cookie: String): String {
        val sb = StringBuilder("/stream?url=").append(enc(u))
        if (referer.isNotEmpty()) sb.append("&referer=").append(enc(referer))
        if (ua.isNotEmpty()) sb.append("&ua=").append(enc(ua))
        if (cookie.isNotEmpty()) sb.append("&cookie=").append(enc(cookie))
        return sb.toString()
    }

    private val uriAttr = Regex("URI=\"([^\"]+)\"")

    private fun rewritePlaylist(text: String, base: String, referer: String, ua: String, cookie: String): String {
        val baseUrl = base.toHttpUrlOrNull()
        fun abs(u: String) = baseUrl?.resolve(u)?.toString() ?: u
        return text.split(Regex("\r?\n")).joinToString("\n") { line ->
            val t = line.trim()
            when {
                t.isEmpty() -> line
                t.startsWith("#") -> uriAttr.replace(line) { m -> "URI=\"${streamUrl(abs(m.groupValues[1]), referer, ua, cookie)}\"" }
                else -> streamUrl(abs(t), referer, ua, cookie)
            }
        }
    }

    private fun stream(req: Req, out: OutputStream, s: Socket) {
        val target = req.query["url"]
        if (target.isNullOrEmpty()) return send(out, 400, "url required".toByteArray(), "text/plain")
        val targetHttp = target.toHttpUrlOrNull()
        if (targetHttp == null || (targetHttp.scheme != "http" && targetHttp.scheme != "https")) {
            return send(out, 400, "invalid url".toByteArray(), "text/plain")
        }
        val isHead = req.method.equals("HEAD", ignoreCase = true)
        val referer = req.query["referer"] ?: ""
        val ua = req.query["ua"] ?: ""
        val cookie = req.query["cookie"] ?: ""
        val b = Request.Builder().url(targetHttp).header("User-Agent", ua.ifEmpty { PLAYER_UA })
            .header("Accept-Encoding", "identity")
        if (isHead) b.head()
        if (referer.isNotEmpty()) b.header("Referer", referer)
        if (cookie.isNotEmpty()) b.header("Cookie", cookie)
        val targetIsM3u8 = Regex("\\.m3u8(\\?|$)", RegexOption.IGNORE_CASE).containsMatchIn(targetHttp.encodedPath + (targetHttp.encodedQuery?.let { "?$it" } ?: ""))
        if (!targetIsM3u8) {
            req.headers["range"]?.let { b.header("Range", it) }
            req.headers["if-range"]?.let { b.header("If-Range", it) }
        }
        // обрыв соединения или 5xx от узла — повтор (как в server/index.js)
        var r: okhttp3.Response? = null
        for (attempt in 0..STREAM_RETRY_MS.size) {
            val last = attempt == STREAM_RETRY_MS.size
            try {
                val resp = streamHttp.newCall(b.build()).execute()
                if (last || resp.code < 500) { r = resp; break }
                resp.close()
            } catch (e: IOException) {
                if (last) return send(out, 502, (e.message ?: "upstream error").toByteArray(), "text/plain")
            }
            Thread.sleep(STREAM_RETRY_MS[attempt])
        }
        r!!.use { r ->
            val ctype = r.header("Content-Type") ?: ""
            val hasEncoding = !r.header("Content-Encoding").isNullOrEmpty()
            val finalUrl = r.request.url
            val pathAndQuery = finalUrl.encodedPath + (finalUrl.encodedQuery?.let { "?$it" } ?: "")
            val corsExpose = listOf(
                "Access-Control-Allow-Origin" to "*",
                "Access-Control-Expose-Headers" to "Content-Range, Content-Length, Accept-Ranges, ETag, Last-Modified",
            )
            if (isHead) {
                val hs = ArrayList<Pair<String, String>>(corsExpose)
                for (h in listOf("Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified", "ETag")) {
                    if (h == "Content-Length" && hasEncoding) continue
                    r.header(h)?.let { hs.add(h to it) }
                }
                return writeHead(out, r.code, hs)
            }
            // Kodik отдаёт «…:hls:manifest.m3u8» с Content-Type video/MP2T, поэтому смотрим и на путь
            if (Regex("mpegurl", RegexOption.IGNORE_CASE).containsMatchIn(ctype) ||
                Regex("\\.m3u8(\\?|$)", RegexOption.IGNORE_CASE).containsMatchIn(pathAndQuery)) {
                val text = r.body.string().removePrefix("\uFEFF")
                val plStatus = if (r.code == 206) 200 else r.code
                if (text.startsWith("#EXTM3U")) {
                    val body = rewritePlaylist(text, finalUrl.toString(), referer, ua, cookie).toByteArray()
                    return send(out, plStatus, body, "application/vnd.apple.mpegurl", corsExpose)
                }
                return send(out, plStatus, text.toByteArray(), ctype.ifEmpty { "text/plain" }, corsExpose)
            }
            val hs = ArrayList<Pair<String, String>>(corsExpose)
            for (h in listOf("Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified", "ETag")) {
                if (h == "Content-Length" && hasEncoding) continue
                r.header(h)?.let { hs.add(h to it) }
            }
            writeHead(out, r.code, hs)
            try {
                r.body.byteStream().copyTo(out, 64 * 1024)
            } catch (e: IOException) {
                // Обрыв посреди сегмента: ответ с Connection: close без длины, обычное закрытие выглядело бы как конец
                // целого (укороченного) сегмента — hls.js принимал его, в буфере появлялась дыра. Сброс (RST) — ошибка
                s.setSoLinger(true, 0)
                throw e
            }
        }
    }

    // ---------- вход через Google в системном браузере ----------
    private class GoogleLogin(val created: Long) { @Volatile var result: JSONObject? = null; val done = java.util.concurrent.CountDownLatch(1) }
    private val googleLogins = java.util.concurrent.ConcurrentHashMap<String, GoogleLogin>()

    private fun googleStart(out: OutputStream, keepAlive: Boolean) {
        val now = System.currentTimeMillis()
        googleLogins.entries.removeIf { now - it.value.created > 10 * 60_000 }
        val bytes = ByteArray(18).also { java.security.SecureRandom().nextBytes(it) }
        val n = Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
        googleLogins[n] = GoogleLogin(now)
        // localhost, а не 127.0.0.1: в разрешённых доменах Firebase-проекта есть только localhost
        // app=android — страница после входа сама возвращает в приложение (intent://), а не просит вернуться вручную
        val body = JSONObject().put("n", n).put("url", "http://localhost:$port/google-auth.html?n=$n&app=android")
        send(out, 200, body.toString().toByteArray(), JSON_TYPE, keepAlive = keepAlive)
    }

    private fun googleResult(req: Req, out: OutputStream, keepAlive: Boolean) {
        val j = try { JSONObject(String(req.body, Charsets.UTF_8)) } catch (_: Exception) { JSONObject() }
        val s = googleLogins[j.optString("n")]
        val token = j.optString("idToken")
        val ok = s != null && token.isNotEmpty()
        if (s != null && ok) {
            s.result = JSONObject().put("field", "googleIdToken").put("token", token).put("email", j.optString("email"))
            s.done.countDown()
        }
        send(out, 200, JSONObject().put("ok", ok).toString().toByteArray(), JSON_TYPE, keepAlive = keepAlive)
    }

    // Ждёт результат до 25 с; { pending: true } — ещё не вошли (фронтенд повторяет запрос)
    private fun googleWait(req: Req, out: OutputStream, keepAlive: Boolean) {
        val n = req.query["n"] ?: ""
        val s = googleLogins[n]
            ?: return send(out, 200, JSONObject().put("error", "Сеанс входа устарел, начните заново").toString().toByteArray(), JSON_TYPE, keepAlive = keepAlive)
        if (s.result == null) s.done.await(25, java.util.concurrent.TimeUnit.SECONDS)
        val r = s.result
        if (r != null) googleLogins.remove(n)
        send(out, 200, (r ?: JSONObject().put("pending", true)).toString().toByteArray(), JSON_TYPE, keepAlive = keepAlive)
    }

    // ---------- фронтенд ----------
    private fun static(req: Req, out: OutputStream, keepAlive: Boolean) {
        var p = req.path
        if (p == "/" || !p.substringAfterLast('/').contains('.')) p = "/index.html" // SPA history fallback
        if (p.contains("..") || p.contains('\\') || p.contains('\u0000')) return send(out, 403, "forbidden".toByteArray(), "text/plain", keepAlive = keepAlive)
        val data = staticCache[p] ?: try {
            val bytes = assets.open("www$p").use { it.readBytes() }
            if (bytes.size <= 512 * 1024 && staticCache.size < 320) staticCache[p] = bytes
            bytes
        } catch (_: FileNotFoundException) {
            return send(out, 404, "not found".toByteArray(), "text/plain", keepAlive = keepAlive)
        }
        val etag = "\"v$appVersion-${data.size}\""
        if (req.headers["if-none-match"] == etag) {
            writeHead(out, 304, listOf("ETag" to etag, "Cache-Control" to "no-cache"), keepAlive)
            return
        }
        val ext = p.substringAfterLast('.', "").lowercase()
        val mime = MIME[ext] ?: "application/octet-stream"
        if (req.method.equals("HEAD", ignoreCase = true)) {
            writeHead(out, 200, listOf("Content-Type" to mime, "Content-Length" to data.size.toString(), "Cache-Control" to "no-cache", "ETag" to etag), keepAlive)
            return
        }
        send(out, 200, data, mime, extra = listOf("ETag" to etag), cacheControl = "no-cache", keepAlive = keepAlive)
    }

    companion object {
        private const val TAG = "NavixServer"
        private val PORTS = 38371..38380
        private const val JSON_TYPE = "application/json; charset=utf-8"
        // Встроенный плеер: тот же User-Agent, что у server/index.js (PLAYER_UA)
        private const val PLAYER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/96.0.4664.45 Safari/537.36"
        private val STREAM_RETRY_MS = longArrayOf(300, 900) // как RETRY_DELAYS в server/index.js
        private val MIME = mapOf(
            "html" to "text/html; charset=utf-8", "js" to "text/javascript; charset=utf-8", "mjs" to "text/javascript; charset=utf-8",
            "css" to "text/css; charset=utf-8", "json" to "application/json; charset=utf-8", "svg" to "image/svg+xml",
            "png" to "image/png", "jpg" to "image/jpeg", "webp" to "image/webp", "ico" to "image/x-icon",
            "woff2" to "font/woff2", "ttf" to "font/ttf", "otf" to "font/otf", "wasm" to "application/wasm",
            "glsl" to "text/plain; charset=utf-8", "txt" to "text/plain; charset=utf-8",
        )
        private fun enc(s: String) = java.net.URLEncoder.encode(s, "UTF-8").replace("+", "%20")
        private fun reason(code: Int) = when (code) {
            200 -> "OK"; 204 -> "No Content"; 206 -> "Partial Content"; 301 -> "Moved Permanently"; 302 -> "Found"; 304 -> "Not Modified"
            400 -> "Bad Request"; 403 -> "Forbidden"; 404 -> "Not Found"; 413 -> "Payload Too Large"; 416 -> "Range Not Satisfiable"
            502 -> "Bad Gateway"; 599 -> "Relay Error"; else -> "Status"
        }
    }
}

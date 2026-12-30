import Foundation
import Network
import Security

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}

private final class StreamTaskContext {
  let conn: NWConnection
  let method: String
  let origUrl: URL
  let referer: String
  let ua: String
  let cookie: String
  let origin: String

  var httpResponse: HTTPURLResponse?
  var headersSent = false
  var bufferingM3U8 = false
  var sniffing = false
  var buffer = Data()
  var closed = false
  var retryAttempt = 0
  var urlReq: URLRequest?
  var retryWork: DispatchWorkItem?
  var activeTask: URLSessionDataTask?

  init(conn: NWConnection, method: String, origUrl: URL, referer: String, ua: String, cookie: String, origin: String) {
    self.conn = conn
    self.method = method
    self.origUrl = origUrl
    self.referer = referer
    self.ua = ua
    self.cookie = cookie
    self.origin = origin
  }
}

final class LocalServer: NSObject, URLSessionDataDelegate {
  private static let preferredPorts: [UInt16] = Array(38371...38380)
  private static let streamRetryDelays: [TimeInterval] = [0.25, 0.7]
  private static let binarySegmentExtensions: Set<String> = ["ts", "m4s", "m4a", "aac", "mp4", "cmfv", "cmfa", "key", "vtt", "mkv", "webm"]

  let relayKey: String
  var onExportFile: ((URL) -> Void)?
  private let wwwRoot: URL
  private let appVersion: String
  private var staticCache: [String: Data] = [:]
  private var listener: NWListener?
  private let queue = DispatchQueue(label: "com.naviuki.anix.localserver", qos: .userInitiated)
  private var defaultSession: URLSession!
  private var noRedirectSession: URLSession!
  private var streamSession: URLSession!
  private let noRedirectDelegate = NoRedirectDelegate()
  private var streamTasks: [Int: StreamTaskContext] = [:]

  private(set) var port: UInt16 = 0
  private var isReady = false
  private var isStopped = false
  private var isBinding = false
  private var pendingWaiters: [(UInt16) -> Void] = []

  init(wwwRoot: URL, appVersion: String = "0") {
    self.wwwRoot = wwwRoot
    self.appVersion = appVersion
    self.relayKey = LocalServer.generateKey()
    super.init()

    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = 30
    cfg.timeoutIntervalForResource = 60
    cfg.httpMaximumConnectionsPerHost = 12
    cfg.waitsForConnectivity = false
    cfg.httpShouldSetCookies = false
    cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
    self.defaultSession = URLSession(configuration: cfg)

    let noRedirCfg = URLSessionConfiguration.ephemeral
    noRedirCfg.timeoutIntervalForRequest = 30
    noRedirCfg.timeoutIntervalForResource = 60
    noRedirCfg.httpMaximumConnectionsPerHost = 12
    noRedirCfg.waitsForConnectivity = false
    noRedirCfg.httpShouldSetCookies = false
    noRedirCfg.requestCachePolicy = .reloadIgnoringLocalCacheData
    self.noRedirectSession = URLSession(configuration: noRedirCfg, delegate: noRedirectDelegate, delegateQueue: nil)

    let streamCfg = URLSessionConfiguration.ephemeral
    streamCfg.timeoutIntervalForRequest = 15
    streamCfg.timeoutIntervalForResource = 600
    streamCfg.httpMaximumConnectionsPerHost = 16
    streamCfg.networkServiceType = .video
    streamCfg.waitsForConnectivity = false
    streamCfg.httpShouldUsePipelining = false
    streamCfg.httpShouldSetCookies = false
    streamCfg.requestCachePolicy = .reloadIgnoringLocalCacheData
    let streamOpQueue = OperationQueue()
    streamOpQueue.underlyingQueue = queue
    streamOpQueue.maxConcurrentOperationCount = 1
    self.streamSession = URLSession(configuration: streamCfg, delegate: self, delegateQueue: streamOpQueue)
  }

  private static func generateKey() -> String {
    var bytes = [UInt8](repeating: 0, count: 16)
    _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    return bytes.map { String(format: "%02x", $0) }.joined()
  }

  func start(completion: @escaping (Result<UInt16, Error>) -> Void) {
    // Детерминированный порт (38371..38380), чтобы WKWebView сохранял localStorage между перезапусками
    queue.async {
      self.isStopped = false
      self.isBinding = true
      self.tryBindPort(candidates: LocalServer.preferredPorts, index: 0, completion: completion)
    }
  }

  /// Проверяет, что локальный сервер активен после выхода из фона; если iOS закрыла или подвесила сокет — переподнимает на том же порту.
  func ensureRunning(forceProbe: Bool = false, completion: @escaping (UInt16) -> Void) {
    queue.async {
      if self.isStopped {
        DispatchQueue.main.async { completion(0) }
        return
      }
      if self.isReady, self.listener != nil, self.port > 0 {
        let p = self.port
        if !forceProbe {
          DispatchQueue.main.async { completion(p) }
          return
        }
        // После сворачивания iOS может молча закрыть TCP-сокет, пока NWListener ещё считает себя .ready.
        // Делаем быстрый loopback-запрос /__ping и переподнимаем слушатель, если он не отвечает.
        self.probeLoopback(port: p) { [weak self] alive in
          guard let self = self else { return }
          if alive {
            DispatchQueue.main.async { completion(p) }
          } else {
            self.queue.async {
              self.rebindLocked(completion: completion)
            }
          }
        }
        return
      }
      self.rebindLocked(completion: completion)
    }
  }

  private func probeLoopback(port: UInt16, completion: @escaping (Bool) -> Void) {
    guard let url = URL(string: "http://127.0.0.1:\(port)/__ping") else {
      completion(false)
      return
    }
    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = 0.7
    cfg.timeoutIntervalForResource = 0.9
    cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
    let session = URLSession(configuration: cfg)
    let task = session.dataTask(with: url) { data, response, error in
      let ok = error == nil
        && (response as? HTTPURLResponse)?.statusCode == 200
        && data != nil
      session.invalidateAndCancel()
      completion(ok)
    }
    task.resume()
  }

  private func rebindLocked(completion: @escaping (UInt16) -> Void) {
    if isStopped {
      DispatchQueue.main.async { completion(0) }
      return
    }
    pendingWaiters.append(completion)
    if isBinding { return }
    isBinding = true
    isReady = false
    listener?.cancel()
    listener = nil
    var candidates: [UInt16] = []
    if port > 0 { candidates.append(port) }
    for p in LocalServer.preferredPorts where !candidates.contains(p) {
      candidates.append(p)
    }
    tryBindPort(candidates: candidates, index: 0) { [weak self] result in
      guard let self = self else { return }
      self.queue.async {
        self.isBinding = false
        let resolvedPort: UInt16
        switch result {
        case .success(let p): resolvedPort = p
        case .failure: resolvedPort = 0
        }
        self.flushWaiters(port: resolvedPort)
      }
    }
  }

  private func flushWaiters(port: UInt16) {
    let waiters = pendingWaiters
    pendingWaiters.removeAll()
    guard !waiters.isEmpty else { return }
    DispatchQueue.main.async {
      for cb in waiters { cb(port) }
    }
  }

  private func tryBindPort(candidates: [UInt16], index: Int, completion: @escaping (Result<UInt16, Error>) -> Void) {
    let targetPort: NWEndpoint.Port = index < candidates.count
      ? (NWEndpoint.Port(rawValue: candidates[index]) ?? .any)
      : .any

    do {
      let tcpOptions = NWProtocolTCP.Options()
      tcpOptions.noDelay = true
      let params = NWParameters(tls: nil, tcp: tcpOptions)
      params.allowLocalEndpointReuse = true
      params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: targetPort)
      let listener = try NWListener(using: params)
      self.listener = listener

      var settled = false
      let advanceOnError: (Error) -> Void = { [weak self] err in
        guard let self = self, !settled else { return }
        settled = true
        listener.cancel()
        if self.listener === listener { self.listener = nil }
        if index < candidates.count {
          self.tryBindPort(candidates: candidates, index: index + 1, completion: completion)
        } else {
          self.isReady = false
          self.isBinding = false
          self.flushWaiters(port: 0)
          DispatchQueue.main.async { completion(.failure(err)) }
        }
      }

      self.queue.asyncAfter(deadline: .now() + 2.0) { [weak self] in
        guard let self = self, !settled, self.listener === listener else { return }
        advanceOnError(NSError(domain: "LocalServer", code: -2, userInfo: [NSLocalizedDescriptionKey: "Bind timeout"]))
      }

      listener.stateUpdateHandler = { [weak self] state in
        guard let self = self else { return }
        switch state {
        case .ready:
          let p = listener.port?.rawValue ?? 0
          self.port = p
          self.isReady = true
          self.isBinding = false
          self.flushWaiters(port: p)
          if !settled {
            settled = true
            DispatchQueue.main.async { completion(.success(p)) }
          }
        case .waiting:
          if settled && self.listener === listener {
            // Сокет приостановлен ОС (фон) — заставим ensureRunning переподнять его при возврате
            self.isReady = false
          }
        case .failed(let err):
          if !settled {
            advanceOnError(err)
          } else if self.listener === listener {
            // Слушатель оборвался в фоне (iOS приостановила сокет) — сбрасываем флаг, чтобы ensureRunning поднял заново
            self.isReady = false
            listener.cancel()
            self.listener = nil
          }
        case .cancelled:
          if self.listener === listener {
            self.isReady = false
            self.listener = nil
          }
        default:
          break
        }
      }

      listener.newConnectionHandler = { [weak self] conn in
        self?.handleConnection(conn)
      }
      listener.start(queue: queue)
    } catch {
      if index < candidates.count {
        tryBindPort(candidates: candidates, index: index + 1, completion: completion)
      } else {
        isReady = false
        isBinding = false
        flushWaiters(port: 0)
        DispatchQueue.main.async { completion(.failure(error)) }
      }
    }
  }

  func stop() {
    queue.async {
      self.isStopped = true
      self.isReady = false
      self.isBinding = false
      self.listener?.cancel()
      self.listener = nil
      self.flushWaiters(port: 0)
    }
    defaultSession.invalidateAndCancel()
    noRedirectSession.invalidateAndCancel()
    streamSession.invalidateAndCancel()
  }

  // MARK: - HTTP Connection Handling

  private func handleConnection(_ conn: NWConnection) {
    conn.start(queue: queue)
    readRequest(conn: conn, chunks: [], totalBytes: 0, handled: 0)
  }

  private struct ParsedRequest {
    let method: String
    let rawTarget: String
    let path: String
    let queryItems: [URLQueryItem]
    let headers: [String: String]
    let body: Data
    let exportTempURL: URL?
  }

  private func decodeExportFilename(_ rawHeader: String?) -> String {
    let fallback = "episode.mp4"
    guard let h = rawHeader, !h.isEmpty else { return fallback }
    let decoded = h.removingPercentEncoding ?? h
    let base = (decoded.replacingOccurrences(of: "\\", with: "/") as NSString).lastPathComponent
      .replacingOccurrences(of: "\0", with: "")
      .replacingOccurrences(of: "\r", with: "")
      .replacingOccurrences(of: "\n", with: "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if base.isEmpty || base == "." || base == ".." { return fallback }
    let ns = base as NSString
    let ext = ns.pathExtension
    let stem = ns.deletingPathExtension
    let uuid = String(UUID().uuidString.prefix(8))
    let maxStem = max(1, 140 - ext.count - uuid.count - 2)
    let clippedStem = String(stem.prefix(maxStem))
    return ext.isEmpty ? "\(clippedStem)-\(uuid)" : "\(clippedStem)-\(uuid).\(ext)"
  }

  private func streamExportBody(
    conn: NWConnection,
    method: String,
    rawTarget: String,
    path: String,
    queryItems: [URLQueryItem],
    headers: [String: String],
    initial: Data,
    contentLength: Int?,
    isChunked: Bool,
    keepAlive: Bool,
    onComplete: (() -> Void)?
  ) {
    guard headers["x-relay-key"] == relayKey else {
      sendSimple(conn: conn, status: 403, body: "Forbidden")
      return
    }
    let maxBody = 2 * 1024 * 1024 * 1024 // 2 GiB
    if let cl = contentLength, cl > maxBody {
      sendSimple(conn: conn, status: 413, body: "Payload Too Large")
      return
    }
    let safeName = decodeExportFilename(headers["x-export-name"])
    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("navix-exp-\(safeName)")
    FileManager.default.createFile(atPath: tmp.path, contents: nil)
    guard let fh = try? FileHandle(forWritingTo: tmp) else {
      sendSimple(conn: conn, status: 500, body: "Failed to open temp file")
      return
    }

    var written = 0
    var chunkBuf = Data()
    var chunkRemaining = -1
    var chunkDone = false

    func fail(_ status: Int, _ msg: String) {
      try? fh.close()
      try? FileManager.default.removeItem(at: tmp)
      self.sendSimple(conn: conn, status: status, body: msg)
    }

    func finish() {
      try? fh.close()
      guard written > 0 else {
        try? FileManager.default.removeItem(at: tmp)
        self.sendSimple(conn: conn, status: 400, body: "Empty export body")
        return
      }
      let req = ParsedRequest(
        method: method,
        rawTarget: rawTarget,
        path: path,
        queryItems: queryItems,
        headers: headers,
        body: Data(),
        exportTempURL: tmp
      )
      self.route(req, conn: conn, keepAlive: keepAlive, onComplete: onComplete)
    }

    func consumeChunked(_ data: Data) -> Bool {
      if !data.isEmpty { chunkBuf.append(data) }
      while true {
        if chunkRemaining < 0 {
          guard let crlf = chunkBuf.range(of: Data([0x0D, 0x0A])) else { return true }
          let sizeData = chunkBuf.subdata(in: 0..<crlf.lowerBound)
          chunkBuf.removeSubrange(0..<crlf.upperBound)
          guard let sizeLine = String(data: sizeData, encoding: .ascii)?
            .split(separator: ";").first?.trimmingCharacters(in: .whitespaces),
            let sz = Int(sizeLine, radix: 16), sz >= 0
          else {
            fail(400, "Invalid chunk size")
            return false
          }
          if sz == 0 {
            chunkDone = true
            return true
          }
          chunkRemaining = sz
        }
        let avail = chunkBuf.count
        if avail == 0 { return true }
        let take = min(avail, chunkRemaining)
        if written + take > maxBody {
          fail(413, "Payload Too Large")
          return false
        }
        do {
          try fh.write(contentsOf: chunkBuf.subdata(in: 0..<take))
        } catch {
          fail(500, "Write error")
          return false
        }
        written += take
        chunkRemaining -= take
        chunkBuf.removeSubrange(0..<take)
        if chunkRemaining == 0 {
          if chunkBuf.count < 2 { return true }
          chunkBuf.removeSubrange(0..<2) // trailing \r\n
          chunkRemaining = -1
        }
      }
    }

    func pump() {
      let timeoutWork = DispatchWorkItem {
        try? fh.close()
        try? FileManager.default.removeItem(at: tmp)
        conn.cancel()
      }
      queue.asyncAfter(deadline: .now() + 30, execute: timeoutWork)
      conn.receive(minimumIncompleteLength: 1, maximumLength: 131072) { [weak self] data, _, isComplete, error in
        timeoutWork.cancel()
        guard let self = self else {
          try? fh.close()
          try? FileManager.default.removeItem(at: tmp)
          conn.cancel()
          return
        }
        if error != nil {
          fail(400, "Upload interrupted")
          return
        }
        if let d = data, !d.isEmpty {
          if isChunked {
            if !consumeChunked(d) { return }
          } else {
            let take = contentLength.map { min(d.count, max(0, $0 - written)) } ?? d.count
            if written + take > maxBody { fail(413, "Payload Too Large"); return }
            do {
              try fh.write(contentsOf: take == d.count ? d : d.subdata(in: 0..<take))
            } catch {
              fail(500, "Write error")
              return
            }
            written += take
          }
        }
        if (isChunked && chunkDone) || (!isChunked && contentLength != nil && written >= contentLength!) || isComplete {
          finish()
          return
        }
        _ = self
        pump()
      }
    }

    if !initial.isEmpty {
      if isChunked {
        if !consumeChunked(initial) { return }
        if chunkDone { finish(); return }
      } else {
        let take = contentLength.map { min(initial.count, max(0, $0 - written)) } ?? initial.count
        if written + take > maxBody { fail(413, "Payload Too Large"); return }
        do {
          try fh.write(contentsOf: take == initial.count ? initial : initial.subdata(in: 0..<take))
        } catch {
          fail(500, "Write error")
          return
        }
        written += take
        if let cl = contentLength, written >= cl { finish(); return }
      }
    } else if let cl = contentLength, cl == 0 && !isChunked {
      fail(400, "Empty export body")
      return
    }
    pump()
  }

  private func readRequest(conn: NWConnection, chunks: [Data], totalBytes: Int, handled: Int = 0) {
    let timeoutWork = DispatchWorkItem {
      conn.cancel()
    }
    queue.asyncAfter(deadline: .now() + 20, execute: timeoutWork)
    conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
      timeoutWork.cancel()
      guard let self = self else { conn.cancel(); return }
      if error != nil {
        conn.cancel()
        return
      }
      var nextChunks = chunks
      var nextTotal = totalBytes
      if let chunk = data, !chunk.isEmpty {
        nextChunks.append(chunk)
        nextTotal += chunk.count
      }
      let buf = nextChunks.count == 1 ? nextChunks[0] : nextChunks.reduce(into: Data(capacity: nextTotal)) { $0.append($1) }
      let separator = Data([0x0D, 0x0A, 0x0D, 0x0A]) // \r\n\r\n
      if let range = buf.range(of: separator) {
        let headerData = buf.subdata(in: 0..<range.lowerBound)
        let bodyStart = range.upperBound
        guard let headerStr = String(data: headerData, encoding: .utf8) ?? String(data: headerData, encoding: .isoLatin1) else {
          self.sendSimple(conn: conn, status: 400, body: "Bad Request")
          return
        }
        let lines = headerStr.components(separatedBy: "\r\n")
        guard let first = lines.first else {
          self.sendSimple(conn: conn, status: 400, body: "Bad Request")
          return
        }
        let parts = first.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
        guard parts.count >= 2 else {
          self.sendSimple(conn: conn, status: 400, body: "Bad Request")
          return
        }
        let method = String(parts[0]).uppercased()
        let rawTarget = String(parts[1])
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
          if let colon = line.firstIndex(of: ":") {
            let k = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let v = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            headers[k] = v
          }
        }
        let comps = URLComponents(string: "http://127.0.0.1\(rawTarget)")
        let reqPath = comps?.path ?? "/"
        let isChunked = headers["transfer-encoding"]?.lowercased().contains("chunked") == true
        let contentLength = headers["content-length"].flatMap { Int($0) }
        if reqPath == "/__export" && method == "POST" {
          let initial = bodyStart < buf.count ? buf.subdata(in: bodyStart..<buf.count) : Data()
          self.streamExportBody(
            conn: conn,
            method: method,
            rawTarget: rawTarget,
            path: reqPath,
            queryItems: comps?.queryItems ?? [],
            headers: headers,
            initial: initial,
            contentLength: contentLength,
            isChunked: isChunked,
            keepAlive: false,
            onComplete: nil
          )
          return
        }
        let maxBody = 16 * 1024 * 1024
        let cl = contentLength ?? 0
        if cl < 0 || cl > maxBody {
          self.sendSimple(conn: conn, status: cl < 0 ? 400 : 413, body: cl < 0 ? "Bad Request" : "Payload Too Large")
          return
        }
        let haveBody = buf.count - bodyStart
        if haveBody < cl && !isComplete {
          self.readRequest(conn: conn, chunks: [buf], totalBytes: buf.count, handled: handled)
          return
        }
        let bodyEnd = min(buf.count, bodyStart + cl)
        let body = bodyEnd > bodyStart ? buf.subdata(in: bodyStart..<bodyEnd) : Data()
        let leftover = bodyEnd < buf.count ? buf.subdata(in: bodyEnd..<buf.count) : Data()
        let req = ParsedRequest(
          method: method,
          rawTarget: rawTarget,
          path: reqPath,
          queryItems: comps?.queryItems ?? [],
          headers: headers,
          body: body,
          exportTempURL: nil
        )
        let wantsClose = headers["connection"]?.lowercased().contains("close") == true
        let nextHandled = handled + 1
        let allowKeepAlive = !wantsClose && reqPath != "/stream" && nextHandled < 128 && !self.isStopped
        self.route(req, conn: conn, keepAlive: allowKeepAlive) { [weak self] in
          guard allowKeepAlive, let self = self, !self.isStopped else { return }
          self.readRequest(conn: conn, chunks: leftover.isEmpty ? [] : [leftover], totalBytes: leftover.count, handled: nextHandled)
        }
        return
      }
      if isComplete || nextTotal > 128 * 1024 {
        conn.cancel()
      } else {
        self.readRequest(conn: conn, chunks: nextChunks, totalBytes: nextTotal, handled: handled)
      }
    }
  }

  private func route(_ req: ParsedRequest, conn: NWConnection, keepAlive: Bool = false, onComplete: (() -> Void)? = nil) {
    if req.method == "OPTIONS" {
      sendResponse(
        conn: conn,
        status: 204,
        headers: [
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "*",
        ],
        body: Data(),
        keepAlive: keepAlive,
        onComplete: onComplete
      )
      return
    }
    if req.path == "/__ping" {
      sendSimple(conn: conn, status: 200, body: "ok", keepAlive: keepAlive, onComplete: onComplete)
      return
    }
    if req.path == "/__export" && req.method == "POST" {
      handleExport(req, conn: conn, keepAlive: keepAlive, onComplete: onComplete)
      return
    }
    if req.path == "/__relay" {
      handleRelay(req, conn: conn, keepAlive: keepAlive, onComplete: onComplete)
      return
    }
    if req.path == "/stream" {
      handleStream(req, conn: conn)
      return
    }
    handleStatic(req, conn: conn, keepAlive: keepAlive, onComplete: onComplete)
  }

  // MARK: - /__export (Streamed binary export to iOS Files app via UIDocumentPickerViewController)

  private func handleExport(_ req: ParsedRequest, conn: NWConnection, keepAlive: Bool, onComplete: (() -> Void)?) {
    guard req.headers["x-relay-key"] == relayKey else {
      if let tmp = req.exportTempURL { try? FileManager.default.removeItem(at: tmp) }
      sendSimple(conn: conn, status: 403, body: "Forbidden", keepAlive: keepAlive, onComplete: onComplete)
      return
    }
    guard let tmp = req.exportTempURL else {
      sendSimple(conn: conn, status: 400, body: "Empty export body", keepAlive: keepAlive, onComplete: onComplete)
      return
    }
    if let cb = onExportFile {
      DispatchQueue.main.async { cb(tmp) }
      sendResponse(
        conn: conn,
        status: 200,
        headers: ["Content-Type": "application/json; charset=utf-8"],
        body: Data("{\"ok\":true,\"pending\":true}".utf8),
        keepAlive: keepAlive,
        onComplete: onComplete
      )
    } else {
      try? FileManager.default.removeItem(at: tmp)
      sendResponse(
        conn: conn,
        status: 500,
        headers: ["Content-Type": "application/json; charset=utf-8"],
        body: Data("{\"ok\":false,\"error\":\"Export handler unavailable\"}".utf8),
        keepAlive: keepAlive,
        onComplete: onComplete
      )
    }
  }

  // MARK: - /__relay

  private func handleRelay(_ req: ParsedRequest, conn: NWConnection, keepAlive: Bool, onComplete: (() -> Void)?) {
    guard req.headers["x-relay-key"] == relayKey else {
      sendSimple(conn: conn, status: 403, body: "Forbidden", keepAlive: keepAlive, onComplete: onComplete)
      return
    }
    guard
      let metaB64 = req.headers["x-relay"],
      let metaData = Data(base64Encoded: metaB64),
      let meta = try? JSONSerialization.jsonObject(with: metaData) as? [String: Any],
      let urlStr = meta["url"] as? String,
      let url = URL(string: urlStr),
      let scheme = url.scheme?.lowercased(),
      scheme == "http" || scheme == "https"
    else {
      sendSimple(conn: conn, status: 400, body: "Invalid relay request", keepAlive: keepAlive, onComplete: onComplete)
      return
    }

    let method = (meta["method"] as? String ?? "GET").uppercased()
    let follow = (meta["follow"] as? Bool) ?? true
    let reqHeaders = (meta["headers"] as? [String: Any]) ?? [:]

    var urlReq = URLRequest(url: url)
    urlReq.httpMethod = method
    for (k, v) in reqHeaders {
      let lower = k.lowercased()
      if lower == "host" || lower == "content-length" || lower == "accept-encoding" { continue }
      urlReq.setValue(String(describing: v), forHTTPHeaderField: k)
    }
    if method != "GET" && method != "HEAD" && !req.body.isEmpty {
      urlReq.httpBody = req.body
    }

    let session = follow ? defaultSession! : noRedirectSession!
    let task = session.dataTask(with: urlReq) { [weak self] data, response, error in
      guard let self = self else { conn.cancel(); return }
      if let error = error {
        let nsErr = error as NSError
        let payload: [String: Any] = ["code": "ERR_\(nsErr.code)", "error": error.localizedDescription]
        let jsonData = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
        self.sendResponse(
          conn: conn,
          status: 599,
          headers: ["Content-Type": "application/json; charset=utf-8"],
          body: jsonData,
          keepAlive: keepAlive,
          onComplete: onComplete
        )
        return
      }
      guard let http = response as? HTTPURLResponse else {
        self.sendSimple(conn: conn, status: 599, body: "{\"error\":\"No HTTP response\"}", keepAlive: keepAlive, onComplete: onComplete)
        return
      }
      var list: [[String]] = []
      for (k, v) in http.allHeaderFields {
        let key = String(describing: k).lowercased()
        if key == "content-encoding" || key == "transfer-encoding" || key == "content-length" { continue }
        list.append([key, String(describing: v)])
      }
      let hdrJson = (try? JSONSerialization.data(withJSONObject: list)) ?? Data("[]".utf8)
      let hdrB64 = hdrJson.base64EncodedString()
      let finalUrl = http.url?.absoluteString ?? urlStr
      self.sendResponse(
        conn: conn,
        status: 200,
        headers: [
          "Content-Type": "application/octet-stream",
          "X-Relay-Status": String(http.statusCode),
          "X-Relay-Url": finalUrl,
          "X-Relay-Headers": hdrB64,
        ],
        body: data ?? Data(),
        keepAlive: keepAlive,
        onComplete: onComplete
      )
    }
    task.resume()
  }

  // MARK: - /stream (Streaming MP4 & HLS proxy with m3u8 rewriting)

  private func handleStream(_ req: ParsedRequest, conn: NWConnection) {
    func qp(_ name: String) -> String? {
      req.queryItems.first(where: { $0.name == name })?.value
    }
    guard let urlStr = qp("url"), let url = URL(string: urlStr),
          let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
      sendSimple(conn: conn, status: 400, body: "url required")
      return
    }
    let referer = qp("referer") ?? ""
    let ua = qp("ua") ?? "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
    let cookie = qp("cookie") ?? ""
    let origin = qp("origin") ?? ""

    let isPlaylistUrl = url.pathExtension.lowercased() == "m3u8" || urlStr.lowercased().contains(".m3u8")
    var urlReq = URLRequest(url: url)
    urlReq.httpMethod = req.method == "HEAD" ? "HEAD" : "GET"
    urlReq.setValue(ua, forHTTPHeaderField: "User-Agent")
    // identity гарантирует, что байтовые Range-смещения и Content-Length совпадают с телом ответа 1:1
    urlReq.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    if !referer.isEmpty { urlReq.setValue(referer, forHTTPHeaderField: "Referer") }
    if !cookie.isEmpty { urlReq.setValue(cookie, forHTTPHeaderField: "Cookie") }
    if !origin.isEmpty { urlReq.setValue(origin, forHTTPHeaderField: "Origin") }
    // Плейлисты .m3u8 переписываются целиком — Range/If-Range для них ломает соответствие Content-Range/Content-Length
    if !isPlaylistUrl {
      if let range = req.headers["range"] {
        urlReq.setValue(range, forHTTPHeaderField: "Range")
      }
      if let ifRange = req.headers["if-range"] {
        urlReq.setValue(ifRange, forHTTPHeaderField: "If-Range")
      }
    }

    let ctx = StreamTaskContext(
      conn: conn,
      method: req.method,
      origUrl: url,
      referer: referer,
      ua: ua,
      cookie: cookie,
      origin: origin
    )
    ctx.urlReq = urlReq

    // Если плеер закрыл соединение (например, при перемотке), сразу отменяем загрузку/повтор и чистим буфер
    conn.stateUpdateHandler = { [weak self, weak ctx] state in
      switch state {
      case .failed, .cancelled:
        guard let ctx = ctx else { return }
        self?.queue.async {
          ctx.closed = true
          ctx.retryWork?.cancel()
          ctx.retryWork = nil
          if let t = ctx.activeTask {
            self?.streamTasks.removeValue(forKey: t.taskIdentifier)
            ctx.activeTask = nil
            t.cancel()
          }
          ctx.buffer.removeAll(keepingCapacity: false)
        }
      default:
        break
      }
    }

    startStreamTask(ctx: ctx)
  }

  private func startStreamTask(ctx: StreamTaskContext) {
    guard !ctx.closed, let req = ctx.urlReq else { return }
    let task = streamSession.dataTask(with: req)
    ctx.activeTask = task
    streamTasks[task.taskIdentifier] = ctx
    task.resume()
  }

  private func retryStreamTask(ctx: StreamTaskContext, statusOrErr: String) -> Bool {
    guard !ctx.closed, !ctx.headersSent, ctx.retryAttempt < LocalServer.streamRetryDelays.count else {
      return false
    }
    let delay = LocalServer.streamRetryDelays[ctx.retryAttempt]
    ctx.retryAttempt += 1
    ctx.buffer.removeAll(keepingCapacity: false)
    ctx.bufferingM3U8 = false
    ctx.sniffing = false
    ctx.httpResponse = nil
    let work = DispatchWorkItem { [weak self, weak ctx] in
      guard let self = self, let ctx = ctx, !ctx.closed else { return }
      ctx.retryWork = nil
      self.startStreamTask(ctx: ctx)
    }
    ctx.retryWork = work
    queue.asyncAfter(deadline: .now() + delay, execute: work)
    return true
  }

  // MARK: - URLSessionDataDelegate (runs on `queue`)

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let ctx = streamTasks[dataTask.taskIdentifier], !ctx.closed else {
      completionHandler(.cancel)
      return
    }
    guard let http = response as? HTTPURLResponse else {
      streamTasks.removeValue(forKey: dataTask.taskIdentifier)
      ctx.activeTask = nil
      if !retryStreamTask(ctx: ctx, statusOrErr: "invalid") {
        ctx.closed = true
        sendSimple(conn: ctx.conn, status: 502, body: "Invalid upstream response")
      }
      completionHandler(.cancel)
      return
    }
    if http.statusCode >= 500 && retryStreamTask(ctx: ctx, statusOrErr: "\(http.statusCode)") {
      streamTasks.removeValue(forKey: dataTask.taskIdentifier)
      ctx.activeTask = nil
      completionHandler(.cancel)
      return
    }
    ctx.httpResponse = http

    if ctx.method == "HEAD" {
      let ct = http.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream"
      var respHeaders: [String: String] = [
        "Content-Type": ct,
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, ETag, Last-Modified",
        "Accept-Ranges": "bytes",
      ]
      if let cr = http.value(forHTTPHeaderField: "Content-Range") {
        respHeaders["Content-Range"] = cr
      }
      if let etag = http.value(forHTTPHeaderField: "ETag") {
        respHeaders["ETag"] = etag
      }
      if let lm = http.value(forHTTPHeaderField: "Last-Modified") {
        respHeaders["Last-Modified"] = lm
      }
      let ce = (http.value(forHTTPHeaderField: "Content-Encoding") ?? "").lowercased()
      let len = (ce.isEmpty || ce == "identity") ? (Int(http.value(forHTTPHeaderField: "Content-Length") ?? "0") ?? 0) : 0
      sendResponse(conn: ctx.conn, status: http.statusCode, headers: respHeaders, body: Data(), overrideLength: len)
      ctx.closed = true
      ctx.activeTask = nil
      streamTasks.removeValue(forKey: dataTask.taskIdentifier)
      completionHandler(.cancel)
      return
    }

    let finalUrl = http.url ?? ctx.origUrl
    let ct = http.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream"
    let lowerCt = ct.lowercased()
    let lowerUrl = finalUrl.absoluteString.lowercased()
    let pathExt = finalUrl.pathExtension.lowercased()
    let definitelyM3U8 = lowerCt.contains("mpegurl") ||
      pathExt == "m3u8" ||
      lowerUrl.contains(".m3u8")

    if definitelyM3U8 {
      ctx.bufferingM3U8 = true
      completionHandler(.allow)
      return
    }

    let isKnownBinary = LocalServer.binarySegmentExtensions.contains(pathExt)
    let expLen = http.expectedContentLength
    let couldBeM3U8 = !isKnownBinary &&
      !lowerCt.hasPrefix("video/") &&
      !lowerCt.hasPrefix("audio/") &&
      (expLen < 0 || expLen <= 2 * 1024 * 1024) &&
      (lowerCt.contains("text") || lowerCt.contains("octet-stream") || lowerCt.isEmpty)

    if couldBeM3U8 {
      ctx.sniffing = true
    } else {
      sendStreamHead(ctx: ctx, http: http)
    }
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let ctx = streamTasks[dataTask.taskIdentifier], !ctx.closed, !data.isEmpty else { return }

    if ctx.bufferingM3U8 {
      // Ограничиваем буфер плейлиста (8 МБ), чтобы избежать OOM
      if ctx.buffer.count + data.count <= 8 * 1024 * 1024 {
        ctx.buffer.append(data)
      }
      return
    }

    if ctx.sniffing {
      ctx.buffer.append(data)
      let hasBom = ctx.buffer.count >= 3 && ctx.buffer.starts(with: [0xEF, 0xBB, 0xBF])
      let minBytes = hasBom ? 10 : 7
      if ctx.buffer.count < minBytes { return }
      ctx.sniffing = false
      let slice = hasBom ? ctx.buffer.dropFirst(3).prefix(7) : ctx.buffer.prefix(7)
      if let prefix = String(data: slice, encoding: .utf8), prefix == "#EXTM3U" {
        ctx.bufferingM3U8 = true
        return
      }
      if let http = ctx.httpResponse {
        sendStreamHead(ctx: ctx, http: http)
      }
      let initial = ctx.buffer
      ctx.buffer = Data()
      sendStreamChunk(ctx: ctx, data: initial, task: dataTask)
      return
    }

    sendStreamChunk(ctx: ctx, data: data, task: dataTask)
  }

  private func sendStreamChunk(ctx: StreamTaskContext, data: Data, task: URLSessionTask) {
    guard !ctx.closed else { return }
    ctx.conn.send(content: data, completion: .contentProcessed { [weak self, weak task] error in
      guard error != nil, let task = task else { return }
      self?.queue.async {
        if let c = self?.streamTasks.removeValue(forKey: task.taskIdentifier) {
          c.closed = true
          c.activeTask = nil
          c.buffer.removeAll(keepingCapacity: false)
        }
        task.cancel()
        ctx.conn.cancel()
      }
    })
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let ctx = streamTasks.removeValue(forKey: task.taskIdentifier) else { return }
    ctx.activeTask = nil
    if ctx.closed { return }

    if let error = error {
      let nsErr = error as NSError
      if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
        return
      }
      if !ctx.headersSent && retryStreamTask(ctx: ctx, statusOrErr: nsErr.localizedDescription) {
        return
      }
      ctx.closed = true
      if !ctx.headersSent {
        sendSimple(conn: ctx.conn, status: 502, body: error.localizedDescription)
      } else {
        ctx.conn.cancel()
      }
      return
    }

    ctx.closed = true
    guard let http = ctx.httpResponse else {
      sendSimple(conn: ctx.conn, status: 502, body: "Empty upstream response")
      return
    }

    if ctx.bufferingM3U8 {
      let finalUrl = http.url ?? ctx.origUrl
      var text = String(data: ctx.buffer, encoding: .utf8) ?? String(data: ctx.buffer, encoding: .isoLatin1) ?? ""
      if text.hasPrefix("\u{FEFF}") { text.removeFirst() }
      let rewritten = rewriteM3U8(text, baseUrl: finalUrl, referer: ctx.referer, ua: ctx.ua, cookie: ctx.cookie, origin: ctx.origin)
      sendResponse(
        conn: ctx.conn,
        status: http.statusCode == 206 ? 200 : http.statusCode,
        headers: [
          "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, ETag, Last-Modified",
          "Cache-Control": "no-cache",
        ],
        body: Data(rewritten.utf8)
      )
      return
    }

    if ctx.sniffing {
      ctx.sniffing = false
      sendStreamHead(ctx: ctx, http: http, explicitLength: ctx.buffer.count)
      let payload = ctx.buffer
      ctx.buffer = Data()
      ctx.conn.send(content: payload, isComplete: true, completion: .contentProcessed { _ in
        ctx.conn.cancel()
      })
      return
    }

    if !ctx.headersSent {
      sendStreamHead(ctx: ctx, http: http, explicitLength: 0)
    }
    ctx.conn.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
      ctx.conn.cancel()
    })
  }

  private func sendStreamHead(ctx: StreamTaskContext, http: HTTPURLResponse, explicitLength: Int? = nil) {
    guard !ctx.headersSent else { return }
    ctx.headersSent = true
    let ct = http.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream"
    let ce = (http.value(forHTTPHeaderField: "Content-Encoding") ?? "").lowercased()
    var head = "HTTP/1.1 \(http.statusCode) \(reasonPhrase(http.statusCode))\r\n"
    head += "Content-Type: \(ct)\r\n"
    head += "Access-Control-Allow-Origin: *\r\n"
    head += "Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges, ETag, Last-Modified\r\n"
    head += "Accept-Ranges: bytes\r\n"
    if let cr = http.value(forHTTPHeaderField: "Content-Range") {
      head += "Content-Range: \(cr)\r\n"
    }
    if let etag = http.value(forHTTPHeaderField: "ETag") {
      head += "ETag: \(etag)\r\n"
    }
    if let lm = http.value(forHTTPHeaderField: "Last-Modified") {
      head += "Last-Modified: \(lm)\r\n"
    }
    if let len = explicitLength {
      head += "Content-Length: \(len)\r\n"
    } else if (ce.isEmpty || ce == "identity"), let cl = http.value(forHTTPHeaderField: "Content-Length") {
      head += "Content-Length: \(cl)\r\n"
    }
    head += "Connection: close\r\n\r\n"
    ctx.conn.send(content: Data(head.utf8), completion: .contentProcessed { [weak self] error in
      if error != nil {
        self?.queue.async {
          ctx.closed = true
          ctx.conn.cancel()
        }
      }
    })
  }

  private func streamProxyURL(_ target: String, baseUrl: URL, referer: String, ua: String, cookie: String, origin: String) -> String {
    guard let abs = URL(string: target, relativeTo: baseUrl)?.absoluteURL else { return target }
    var comps = URLComponents()
    comps.path = "/stream"
    var items = [URLQueryItem(name: "url", value: abs.absoluteString)]
    if !referer.isEmpty { items.append(URLQueryItem(name: "referer", value: referer)) }
    if !ua.isEmpty { items.append(URLQueryItem(name: "ua", value: ua)) }
    if !cookie.isEmpty { items.append(URLQueryItem(name: "cookie", value: cookie)) }
    if !origin.isEmpty { items.append(URLQueryItem(name: "origin", value: origin)) }
    comps.queryItems = items
    return comps.string ?? target
  }

  private static let m3u8UriRegex = try? NSRegularExpression(pattern: #"URI="([^"]+)""#, options: [])

  private func rewriteM3U8(_ content: String, baseUrl: URL, referer: String, ua: String, cookie: String, origin: String) -> String {
    let clean = content.hasPrefix("\u{FEFF}") ? String(content.dropFirst()) : content
    let lines = clean.components(separatedBy: .newlines)
    return lines.map { line -> String in
      let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty { return line }
      if trimmed.hasPrefix("#") {
        guard let regex = LocalServer.m3u8UriRegex else { return line }
        let ns = line as NSString
        let matches = regex.matches(in: line, range: NSRange(location: 0, length: ns.length))
        if matches.isEmpty { return line }
        var out = line
        for m in matches.reversed() {
          if m.numberOfRanges >= 2 {
            let uri = ns.substring(with: m.range(at: 1))
            let proxied = streamProxyURL(uri, baseUrl: baseUrl, referer: referer, ua: ua, cookie: cookie, origin: origin)
            if let r = Range(m.range(at: 1), in: out) {
              out.replaceSubrange(r, with: proxied)
            }
          }
        }
        return out
      }
      return streamProxyURL(trimmed, baseUrl: baseUrl, referer: referer, ua: ua, cookie: cookie, origin: origin)
    }.joined(separator: "\n")
  }

  // MARK: - Static Files

  private func handleStatic(_ req: ParsedRequest, conn: NWConnection, keepAlive: Bool, onComplete: (() -> Void)?) {
    let decoded = req.path.removingPercentEncoding ?? req.path
    var rel = decoded.hasPrefix("/") ? String(decoded.dropFirst()) : decoded
    if rel.isEmpty { rel = "index.html" }

    let candidate = wwwRoot.appendingPathComponent(rel).standardizedFileURL
    let rootPath = wwwRoot.standardizedFileURL.path
    guard candidate.path == rootPath || candidate.path.hasPrefix(rootPath + "/") else {
      sendSimple(conn: conn, status: 403, body: "Forbidden", keepAlive: keepAlive, onComplete: onComplete)
      return
    }

    var isDir: ObjCBool = false
    var target = candidate
    if !FileManager.default.fileExists(atPath: target.path, isDirectory: &isDir) || isDir.boolValue {
      if isDir.boolValue {
        let idx = target.appendingPathComponent("index.html")
        if FileManager.default.fileExists(atPath: idx.path) {
          target = idx
        } else {
          target = wwwRoot.appendingPathComponent("index.html")
        }
      } else if !rel.contains(".") {
        target = wwwRoot.appendingPathComponent("index.html")
      } else {
        sendSimple(conn: conn, status: 404, body: "Not Found", keepAlive: keepAlive, onComplete: onComplete)
        return
      }
    }

    let cacheKey = target.path
    let data: Data
    if let cached = staticCache[cacheKey] {
      data = cached
    } else if let loaded = try? Data(contentsOf: target) {
      if loaded.count <= 512 * 1024 && staticCache.count < 320 {
        staticCache[cacheKey] = loaded
      }
      data = loaded
    } else {
      sendSimple(conn: conn, status: 404, body: "Not Found", keepAlive: keepAlive, onComplete: onComplete)
      return
    }
    let etag = "\"v\(appVersion)-\(data.count)\""
    if req.headers["if-none-match"] == etag {
      sendResponse(
        conn: conn,
        status: 304,
        headers: [
          "ETag": etag,
          "Cache-Control": "no-cache",
        ],
        body: Data(),
        keepAlive: keepAlive,
        onComplete: onComplete
      )
      return
    }
    let ext = target.pathExtension.lowercased()
    sendResponse(
      conn: conn,
      status: 200,
      headers: [
        "Content-Type": mimeType(for: ext),
        "Cache-Control": "no-cache",
        "ETag": etag,
      ],
      body: req.method == "HEAD" ? Data() : data,
      overrideLength: req.method == "HEAD" ? data.count : nil,
      keepAlive: keepAlive,
      onComplete: onComplete
    )
  }

  private func mimeType(for ext: String) -> String {
    switch ext {
    case "html", "htm": return "text/html; charset=utf-8"
    case "js", "mjs": return "application/javascript; charset=utf-8"
    case "css": return "text/css; charset=utf-8"
    case "json": return "application/json; charset=utf-8"
    case "webmanifest": return "application/manifest+json; charset=utf-8"
    case "m3u8": return "application/vnd.apple.mpegurl; charset=utf-8"
    case "ts": return "video/mp2t"
    case "mp4", "m4s": return "video/mp4"
    case "svg": return "image/svg+xml"
    case "png": return "image/png"
    case "jpg", "jpeg": return "image/jpeg"
    case "webp": return "image/webp"
    case "ico": return "image/x-icon"
    case "woff2": return "font/woff2"
    case "woff": return "font/woff"
    case "ttf": return "font/ttf"
    case "otf": return "font/otf"
    case "glsl", "txt": return "text/plain; charset=utf-8"
    case "wasm": return "application/wasm"
    default: return "application/octet-stream"
    }
  }

  // MARK: - HTTP Response Writer

  private func sendSimple(conn: NWConnection, status: Int, body: String, keepAlive: Bool = false, onComplete: (() -> Void)? = nil) {
    sendResponse(
      conn: conn,
      status: status,
      headers: ["Content-Type": "text/plain; charset=utf-8"],
      body: Data(body.utf8),
      keepAlive: keepAlive,
      onComplete: onComplete
    )
  }

  private func sendResponse(
    conn: NWConnection,
    status: Int,
    headers: [String: String],
    body: Data,
    overrideLength: Int? = nil,
    keepAlive: Bool = false,
    onComplete: (() -> Void)? = nil
  ) {
    var head = "HTTP/1.1 \(status) \(reasonPhrase(status))\r\n"
    for (k, v) in headers {
      head += "\(k): \(v)\r\n"
    }
    if status != 204 && status != 304 {
      head += "Content-Length: \(overrideLength ?? body.count)\r\n"
    }
    if keepAlive {
      head += "Connection: keep-alive\r\nKeep-Alive: timeout=20, max=128\r\n\r\n"
    } else {
      head += "Connection: close\r\n\r\n"
    }

    var payload = Data(head.utf8)
    payload.append(body)
    if keepAlive {
      conn.send(content: payload, completion: .contentProcessed { error in
        if error != nil {
          conn.cancel()
        } else {
          onComplete?()
        }
      })
    } else {
      conn.send(content: payload, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
        conn.cancel()
      })
    }
  }

  private func reasonPhrase(_ code: Int) -> String {
    switch code {
    case 200: return "OK"
    case 204: return "No Content"
    case 206: return "Partial Content"
    case 304: return "Not Modified"
    case 400: return "Bad Request"
    case 403: return "Forbidden"
    case 404: return "Not Found"
    case 413: return "Payload Too Large"
    case 416: return "Range Not Satisfiable"
    case 502: return "Bad Gateway"
    case 599: return "Relay Error"
    default: return "Status"
    }
  }
}

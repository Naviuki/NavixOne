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

final class LocalServer {
  let relayKey: String
  private let wwwRoot: URL
  private var listener: NWListener?
  private let queue = DispatchQueue(label: "com.naviuki.anix.localserver", qos: .userInitiated)
  private let defaultSession: URLSession
  private let noRedirectSession: URLSession
  private let noRedirectDelegate = NoRedirectDelegate()

  private(set) var port: UInt16 = 0

  init(wwwRoot: URL) {
    self.wwwRoot = wwwRoot
    self.relayKey = LocalServer.generateKey()

    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = 30
    cfg.timeoutIntervalForResource = 60
    cfg.httpShouldSetCookies = false
    cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
    self.defaultSession = URLSession(configuration: cfg)

    let noRedirCfg = URLSessionConfiguration.ephemeral
    noRedirCfg.timeoutIntervalForRequest = 30
    noRedirCfg.timeoutIntervalForResource = 60
    noRedirCfg.httpShouldSetCookies = false
    noRedirCfg.requestCachePolicy = .reloadIgnoringLocalCacheData
    self.noRedirectSession = URLSession(configuration: noRedirCfg, delegate: noRedirectDelegate, delegateQueue: nil)
  }

  private static func generateKey() -> String {
    var bytes = [UInt8](repeating: 0, count: 16)
    _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    return bytes.map { String(format: "%02x", $0) }.joined()
  }

  func start(completion: @escaping (Result<UInt16, Error>) -> Void) {
    do {
      let params = NWParameters.tcp
      params.allowLocalEndpointReuse = true
      params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
      let listener = try NWListener(using: params)
      self.listener = listener

      var completed = false
      listener.stateUpdateHandler = { [weak self] state in
        guard let self = self else { return }
        switch state {
        case .ready:
          let p = listener.port?.rawValue ?? 0
          self.port = p
          if !completed {
            completed = true
            DispatchQueue.main.async { completion(.success(p)) }
          }
        case .failed(let err):
          if !completed {
            completed = true
            DispatchQueue.main.async { completion(.failure(err)) }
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
      DispatchQueue.main.async { completion(.failure(error)) }
    }
  }

  func stop() {
    listener?.cancel()
    listener = nil
  }

  // MARK: - HTTP Connection Handling

  private func handleConnection(_ conn: NWConnection) {
    conn.start(queue: queue)
    readRequest(conn: conn, buffer: Data())
  }

  private struct ParsedRequest {
    let method: String
    let rawTarget: String
    let path: String
    let queryItems: [URLQueryItem]
    let headers: [String: String]
    let body: Data
  }

  private func readRequest(conn: NWConnection, buffer: Data) {
    conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
      guard let self = self else { conn.cancel(); return }
      if error != nil {
        conn.cancel()
        return
      }
      var buf = buffer
      if let chunk = data, !chunk.isEmpty {
        buf.append(chunk)
      }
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
        let contentLength = Int(headers["content-length"] ?? "0") ?? 0
        let haveBody = buf.count - bodyStart
        if haveBody < contentLength && !isComplete {
          self.readRequest(conn: conn, buffer: buf)
          return
        }
        let bodyEnd = min(buf.count, bodyStart + contentLength)
        let body = bodyEnd > bodyStart ? buf.subdata(in: bodyStart..<bodyEnd) : Data()
        let comps = URLComponents(string: "http://127.0.0.1\(rawTarget)")
        let req = ParsedRequest(
          method: method,
          rawTarget: rawTarget,
          path: comps?.path ?? "/",
          queryItems: comps?.queryItems ?? [],
          headers: headers,
          body: body
        )
        self.route(req, conn: conn)
        return
      }
      if isComplete || buf.count > 128 * 1024 {
        conn.cancel()
      } else {
        self.readRequest(conn: conn, buffer: buf)
      }
    }
  }

  private func route(_ req: ParsedRequest, conn: NWConnection) {
    if req.method == "OPTIONS" {
      sendResponse(
        conn: conn,
        status: 204,
        headers: [
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "*",
        ],
        body: Data()
      )
      return
    }
    if req.path == "/__relay" {
      handleRelay(req, conn: conn)
      return
    }
    if req.path == "/stream" {
      handleStream(req, conn: conn)
      return
    }
    handleStatic(req, conn: conn)
  }

  // MARK: - /__relay

  private func handleRelay(_ req: ParsedRequest, conn: NWConnection) {
    guard req.headers["x-relay-key"] == relayKey else {
      sendSimple(conn: conn, status: 403, body: "Forbidden")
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
      sendSimple(conn: conn, status: 400, body: "Invalid relay request")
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

    let session = follow ? defaultSession : noRedirectSession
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
          body: jsonData
        )
        return
      }
      guard let http = response as? HTTPURLResponse else {
        self.sendSimple(conn: conn, status: 599, body: "{\"error\":\"No HTTP response\"}")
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
        body: data ?? Data()
      )
    }
    task.resume()
  }

  // MARK: - /stream (MP4 & HLS proxy with m3u8 rewriting)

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

    var urlReq = URLRequest(url: url)
    urlReq.httpMethod = req.method == "HEAD" ? "HEAD" : "GET"
    urlReq.setValue(ua, forHTTPHeaderField: "User-Agent")
    if !referer.isEmpty { urlReq.setValue(referer, forHTTPHeaderField: "Referer") }
    if !cookie.isEmpty { urlReq.setValue(cookie, forHTTPHeaderField: "Cookie") }
    if !origin.isEmpty { urlReq.setValue(origin, forHTTPHeaderField: "Origin") }
    if let range = req.headers["range"] { urlReq.setValue(range, forHTTPHeaderField: "Range") }

    let task = defaultSession.dataTask(with: urlReq) { [weak self] data, response, error in
      guard let self = self else { conn.cancel(); return }
      if let error = error {
        self.sendSimple(conn: conn, status: 502, body: error.localizedDescription)
        return
      }
      guard let http = response as? HTTPURLResponse else {
        self.sendSimple(conn: conn, status: 502, body: "Invalid upstream response")
        return
      }
      let finalUrl = http.url ?? url
      let ct = (http.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream")
      let lowerCt = ct.lowercased()
      let rawData = data ?? Data()
      let isM3U8 = lowerCt.contains("mpegurl") ||
        finalUrl.pathExtension.lowercased() == "m3u8" ||
        (rawData.count >= 7 && String(data: rawData.prefix(7), encoding: .utf8) == "#EXTM3U")

      if isM3U8 && req.method != "HEAD", let text = String(data: rawData, encoding: .utf8) {
        let rewritten = self.rewriteM3U8(text, baseUrl: finalUrl, referer: referer, ua: ua, cookie: cookie, origin: origin)
        let outData = Data(rewritten.utf8)
        self.sendResponse(
          conn: conn,
          status: http.statusCode,
          headers: [
            "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-cache",
          ],
          body: outData
        )
        return
      }

      var respHeaders: [String: String] = [
        "Content-Type": ct,
        "Access-Control-Allow-Origin": "*",
        "Accept-Ranges": "bytes",
      ]
      if let cr = http.value(forHTTPHeaderField: "Content-Range") {
        respHeaders["Content-Range"] = cr
      }
      self.sendResponse(
        conn: conn,
        status: http.statusCode,
        headers: respHeaders,
        body: req.method == "HEAD" ? Data() : rawData,
        overrideLength: req.method == "HEAD" ? Int(http.value(forHTTPHeaderField: "Content-Length") ?? "0") : nil
      )
    }
    task.resume()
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

  private func rewriteM3U8(_ content: String, baseUrl: URL, referer: String, ua: String, cookie: String, origin: String) -> String {
    let lines = content.components(separatedBy: .newlines)
    let uriRegex = try? NSRegularExpression(pattern: #"URI="([^"]+)""#, options: [])
    return lines.map { line -> String in
      let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty { return line }
      if trimmed.hasPrefix("#") {
        guard let regex = uriRegex else { return line }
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

  private func handleStatic(_ req: ParsedRequest, conn: NWConnection) {
    let decoded = req.path.removingPercentEncoding ?? req.path
    var rel = decoded.hasPrefix("/") ? String(decoded.dropFirst()) : decoded
    if rel.isEmpty { rel = "index.html" }

    let candidate = wwwRoot.appendingPathComponent(rel).standardizedFileURL
    let rootPath = wwwRoot.standardizedFileURL.path
    guard candidate.path.hasPrefix(rootPath) else {
      sendSimple(conn: conn, status: 403, body: "Forbidden")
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
        sendSimple(conn: conn, status: 404, body: "Not Found")
        return
      }
    }

    guard let data = try? Data(contentsOf: target) else {
      sendSimple(conn: conn, status: 404, body: "Not Found")
      return
    }
    sendResponse(
      conn: conn,
      status: 200,
      headers: [
        "Content-Type": mimeType(for: target.pathExtension.lowercased()),
        "Cache-Control": "no-cache",
      ],
      body: req.method == "HEAD" ? Data() : data,
      overrideLength: req.method == "HEAD" ? data.count : nil
    )
  }

  private func mimeType(for ext: String) -> String {
    switch ext {
    case "html", "htm": return "text/html; charset=utf-8"
    case "js", "mjs": return "application/javascript; charset=utf-8"
    case "css": return "text/css; charset=utf-8"
    case "json": return "application/json; charset=utf-8"
    case "svg": return "image/svg+xml"
    case "png": return "image/png"
    case "jpg", "jpeg": return "image/jpeg"
    case "webp": return "image/webp"
    case "ico": return "image/x-icon"
    case "woff2": return "font/woff2"
    case "woff": return "font/woff"
    case "glsl", "txt": return "text/plain; charset=utf-8"
    case "wasm": return "application/wasm"
    default: return "application/octet-stream"
    }
  }

  // MARK: - HTTP Response Writer

  private func sendSimple(conn: NWConnection, status: Int, body: String) {
    sendResponse(
      conn: conn,
      status: status,
      headers: ["Content-Type": "text/plain; charset=utf-8"],
      body: Data(body.utf8)
    )
  }

  private func sendResponse(
    conn: NWConnection,
    status: Int,
    headers: [String: String],
    body: Data,
    overrideLength: Int? = nil
  ) {
    var head = "HTTP/1.1 \(status) \(reasonPhrase(status))\r\n"
    for (k, v) in headers {
      head += "\(k): \(v)\r\n"
    }
    head += "Content-Length: \(overrideLength ?? body.count)\r\n"
    head += "Connection: close\r\n\r\n"

    var payload = Data(head.utf8)
    payload.append(body)
    conn.send(content: payload, completion: .contentProcessed { _ in
      conn.cancel()
    })
  }

  private func reasonPhrase(_ code: Int) -> String {
    switch code {
    case 200: return "OK"
    case 204: return "No Content"
    case 206: return "Partial Content"
    case 400: return "Bad Request"
    case 403: return "Forbidden"
    case 404: return "Not Found"
    case 502: return "Bad Gateway"
    case 599: return "Relay Error"
    default: return "Status"
    }
  }
}

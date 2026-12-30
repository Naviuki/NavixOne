import UIKit
import WebKit
import SafariServices
import AuthenticationServices
import os

final class WebViewController: UIViewController,
  WKScriptMessageHandler,
  WKNavigationDelegate,
  WKUIDelegate,
  ASWebAuthenticationPresentationContextProviding,
  UIDocumentPickerDelegate
{
  private let logger = Logger(subsystem: "com.naviuki.anix", category: "WebView")
  private var server: LocalServer?
  private var webView: WKWebView!
  private var isDarkTheme = true
  private var isPlayerOpen = false
  private var allowPortraitInPlayer = false
  private var orientationLocked = false
  private var lockedMask: UIInterfaceOrientationMask = .allButUpsideDown
  private var authSession: ASWebAuthenticationSession?
  private var socialModal: SocialAuthViewController?
  private var pendingDeepLink: String?
  private var webLoaded = false
  private var exportTempURL: URL?
  private var lastResumeCheck: TimeInterval = 0
  private var isRecovering = false
  private var wasBackgrounded = false
  private var needsReloadOnForeground = false
  private var recoveryRetries = 0

  override var preferredStatusBarStyle: UIStatusBarStyle {
    isDarkTheme ? .lightContent : .darkContent
  }

  override var prefersStatusBarHidden: Bool {
    isPlayerOpen
  }

  override var prefersHomeIndicatorAutoHidden: Bool {
    isPlayerOpen
  }

  override var supportedInterfaceOrientations: UIInterfaceOrientationMask {
    if orientationLocked {
      return lockedMask
    }
    if isPlayerOpen && UIDevice.current.userInterfaceIdiom == .phone && !allowPortraitInPlayer {
      return .landscape
    }
    return UIDevice.current.userInterfaceIdiom == .pad ? .all : .allButUpsideDown
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = UIColor(red: 18/255, green: 18/255, blue: 18/255, alpha: 1)

    guard let wwwRoot = Bundle.main.url(forResource: "www", withExtension: nil) else {
      logger.error("Bundled www directory is missing")
      return
    }
    let shortVer = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0"
    let buildVer = (Bundle.main.infoDictionary?["CFBundleVersion"] as? String) ?? "0"
    let verStamp = "\(shortVer)-\(buildVer)"

    let srv = LocalServer(wwwRoot: wwwRoot, appVersion: verStamp)
    srv.onExportFile = { [weak self] tempUrl in
      self?.presentExportPicker(tempUrl: tempUrl)
    }
    self.server = srv

    setupWebView(relayKey: srv.relayKey, nativeVersion: shortVer)
    observeKeyboard()

    let defaults = UserDefaults.standard
    let prevStamp = defaults.string(forKey: "anix.lastVersionStamp")
    let startAndLoad = {
      srv.start { [weak self] result in
        guard let self = self else { return }
        switch result {
        case .success(let port):
          if let url = URL(string: "http://127.0.0.1:\(port)/") {
            self.webView.load(URLRequest(url: url, cachePolicy: .reloadRevalidatingCacheData, timeoutInterval: 30))
          }
        case .failure(let err):
          self.logger.error("LocalServer failed to start: \(err.localizedDescription)")
        }
      }
    }
    if prevStamp != verStamp {
      defaults.set(verStamp, forKey: "anix.lastVersionStamp")
      let cacheTypes: Set<String> = [WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache]
      WKWebsiteDataStore.default().removeData(ofTypes: cacheTypes, modifiedSince: Date.distantPast) {
        startAndLoad()
      }
    } else {
      startAndLoad()
    }
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
    server?.stop()
  }

  private func setupWebView(relayKey: String, nativeVersion: String) {
    let contentController = WKUserContentController()
    contentController.add(self, name: "anixIOS")

    let keyLiteral = relayKey.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
    let verLiteral = nativeVersion.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
    let reduceTrans = UIAccessibility.isReduceTransparencyEnabled ? "true" : "false"
    let storageJSON = readStorageInfoJSON()
    let bootstrapJS = """
      window.__ANIX_IOS_KEY__ = '\(keyLiteral)';
      window.__ANIX_IOS_VERSION__ = '\(verLiteral)';
      window.__ANIX_REDUCE_TRANSPARENCY__ = \(reduceTrans);
      window.__ANIX_SYSTEM_GLASS__ = !\(reduceTrans);
      window.__anixIosStorageInfo = \(storageJSON);
      window.anixIOS = {
        relayKey: function() { return window.__ANIX_IOS_KEY__; },
        nativeVersion: function() { return window.__ANIX_IOS_VERSION__ || ''; },
        reduceTransparency: function() { return !!window.__ANIX_REDUCE_TRANSPARENCY__; },
        refreshStorageInfo: function() {
          try { window.webkit.messageHandlers.anixIOS.postMessage({ cmd: 'refreshStorageInfo', payload: {} }); } catch (_) {}
        },
        post: function(cmd, payload) {
          try { window.webkit.messageHandlers.anixIOS.postMessage({ cmd: cmd, payload: payload || {} }); } catch (_) {}
        }
      };
    """
    let script = WKUserScript(source: bootstrapJS, injectionTime: .atDocumentStart, forMainFrameOnly: true)
    contentController.addUserScript(script)

    let config = WKWebViewConfiguration()
    config.userContentController = contentController
    config.allowsInlineMediaPlayback = true
    config.allowsPictureInPictureMediaPlayback = true
    config.allowsAirPlayForMediaPlayback = true
    config.mediaTypesRequiringUserActionForPlayback = []
    config.applicationNameForUserAgent = "AnixIOS/2.0"

    let wv = WKWebView(frame: view.bounds, configuration: config)
    wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    wv.navigationDelegate = self
    wv.uiDelegate = self
    let bg = UIColor(red: 18/255, green: 18/255, blue: 18/255, alpha: 1)
    // isOpaque = false убирает системный белый фон WebKit при сбросе WebContent-процесса в фоне
    wv.isOpaque = false
    wv.backgroundColor = .clear
    wv.scrollView.backgroundColor = bg
    wv.scrollView.contentInsetAdjustmentBehavior = .never
    wv.scrollView.bounces = false
    wv.allowsBackForwardNavigationGestures = true
    view.addSubview(wv)
    self.webView = wv
  }

  private func observeKeyboard() {
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(onKeyboardShow),
      name: UIResponder.keyboardWillShowNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(onKeyboardHide),
      name: UIResponder.keyboardWillHideNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(onReduceTransparencyChanged),
      name: UIAccessibility.reduceTransparencyStatusDidChangeNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(onAppDidEnterBackground),
      name: UIApplication.didEnterBackgroundNotification,
      object: nil
    )
  }

  @objc private func onAppDidEnterBackground() {
    handleDidEnterBackground()
  }

  @objc private func onReduceTransparencyChanged() {
    let reduced = UIAccessibility.isReduceTransparencyEnabled ? "true" : "false"
    let glass = UIAccessibility.isReduceTransparencyEnabled ? "false" : "true"
    evalJS("window.__ANIX_REDUCE_TRANSPARENCY__ = \(reduced); window.__ANIX_SYSTEM_GLASS__ = \(glass); window.__anixSystemGlassChanged && window.__anixSystemGlassChanged(\(glass));")
  }

  @objc private func onKeyboardShow() {
    evalJS("window.__anixIme && window.__anixIme(true)")
  }

  @objc private func onKeyboardHide() {
    evalJS("window.__anixIme && window.__anixIme(false)")
  }

  // MARK: - Deep Links

  func receiveDeepLink(_ urlString: String) {
    pendingDeepLink = urlString
    if webLoaded {
      let escaped = jsString(urlString)
      evalJS("window.__anixDeepLink && window.__anixDeepLink(\(escaped))")
    }
  }

  // MARK: - Foreground Resume Recovery

  func handleDidEnterBackground() {
    DispatchQueue.main.async { [weak self] in
      self?.wasBackgrounded = true
    }
  }

  /// Вызывается при возврате из фона: проверяет локальный сервер (реальным /__ping) и живость WKWebView,
  /// чтобы приложение никогда не оставалось на пустом белом/сером экране.
  func handleForegroundResume(force: Bool = false) {
    DispatchQueue.main.async { [weak self] in
      guard let self = self, let srv = self.server, self.webView != nil else { return }
      let urgent = force || self.needsReloadOnForeground || !self.webLoaded
      let now = ProcessInfo.processInfo.systemUptime
      if !urgent && (now - self.lastResumeCheck < 0.6 || self.isRecovering) { return }
      self.lastResumeCheck = now
      let shouldProbe = self.wasBackgrounded || urgent
      self.wasBackgrounded = false

      srv.ensureRunning(forceProbe: shouldProbe) { [weak self] port in
        guard let self = self, let wv = self.webView else { return }
        guard port > 0 else {
          self.scheduleRetryRecovery()
          return
        }
        let currentURL = wv.url
        let needsLoad = self.needsReloadOnForeground
          || !self.webLoaded
          || currentURL == nil
          || currentURL?.absoluteString == "about:blank"
          || currentURL?.port != Int(port)
        if needsLoad {
          self.needsReloadOnForeground = false
          self.reloadLocalApp(port: port)
          return
        }

        var settled = false
        let triggerRecover = { [weak self] in
          guard let self = self, !settled else { return }
          settled = true
          self.logger.warning("WKWebView unresponsive or blank after background — recovering")
          self.reloadLocalApp(port: port)
        }

        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) {
          if !settled { triggerRecover() }
        }

        let healthCheck = "Boolean(window.__anixAlive && window.__anixAlive() && document.readyState === 'complete' && document.body && document.body.childElementCount > 0)"
        wv.evaluateJavaScript(healthCheck) { result, error in
          if settled { return }
          if error != nil || (result as? Bool) != true {
            triggerRecover()
          } else {
            settled = true
            self.recoveryRetries = 0
            wv.evaluateJavaScript("window.__anixResume && window.__anixResume()", completionHandler: nil)
          }
        }
      }
    }
  }

  private func scheduleRetryRecovery() {
    guard recoveryRetries < 4 else {
      isRecovering = false
      return
    }
    recoveryRetries += 1
    let delay = Double(recoveryRetries) * 0.45
    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
      guard let self = self else { return }
      if UIApplication.shared.applicationState == .background {
        self.needsReloadOnForeground = true
        self.isRecovering = false
        return
      }
      self.server?.ensureRunning(forceProbe: true) { [weak self] p in
        if p > 0 { self?.reloadLocalApp(port: p) }
        else { self?.scheduleRetryRecovery() }
      }
    }
  }

  private func reloadLocalApp(port: UInt16) {
    guard let url = URL(string: "http://127.0.0.1:\(port)/") else { return }
    isRecovering = true
    webLoaded = false
    needsReloadOnForeground = false
    let req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
    webView?.load(req)
    DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) { [weak self] in
      guard let self = self else { return }
      if self.isRecovering && !self.webLoaded {
        self.isRecovering = false
        self.scheduleRetryRecovery()
      }
    }
  }

  // MARK: - WKNavigationDelegate

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    webLoaded = true
    isRecovering = false
    needsReloadOnForeground = false
    recoveryRetries = 0
    if let link = pendingDeepLink {
      let escaped = jsString(link)
      evalJS("window.__anixPendingLink = \(escaped); window.__anixDeepLink && window.__anixDeepLink(\(escaped));")
    }
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    let nsErr = error as NSError
    if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
    logger.warning("Provisional navigation failed (\(nsErr.localizedDescription)) — retrying after server check")
    webLoaded = false
    isRecovering = false
    scheduleRetryRecovery()
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    let nsErr = error as NSError
    if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
    logger.warning("Navigation failed (\(nsErr.localizedDescription)) — retrying after server check")
    webLoaded = false
    isRecovering = false
    scheduleRetryRecovery()
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    logger.warning("WKWebView content process terminated")
    webLoaded = false
    isRecovering = false
    needsReloadOnForeground = true
    // Если процесс убит iOS в фоне — НЕ перезагружаем до возврата на экран (в фоне сокет и WebKit заморожены)
    if UIApplication.shared.applicationState == .background {
      return
    }
    handleForegroundResume(force: true)
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.allow)
      return
    }
    if url.scheme == "about" || url.scheme == "blob" {
      decisionHandler(.allow)
      return
    }
    if (url.host == "127.0.0.1" || url.host == "localhost"),
       let serverPort = server?.port, serverPort > 0,
       url.port == Int(serverPort) {
      decisionHandler(.allow)
      return
    }
    if navigationAction.navigationType == .linkActivated || navigationAction.targetFrame == nil {
      openExternalURL(url)
      decisionHandler(.cancel)
      return
    }
    decisionHandler(.allow)
  }

  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let url = navigationAction.request.url {
      openExternalURL(url)
    }
    return nil
  }

  // MARK: - WKScriptMessageHandler

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard
      let body = message.body as? [String: Any],
      let cmd = body["cmd"] as? String
    else { return }
    let payload = (body["payload"] as? [String: Any]) ?? [:]

    switch cmd {
    case "haptic":
      triggerHaptic(payload["kind"] as? String ?? "tap")
    case "openExternal":
      if let s = payload["url"] as? String, let u = URL(string: s) {
        openExternalURL(u)
      }
    case "share":
      let text = payload["text"] as? String ?? ""
      shareText(text)
    case "saveFile":
      let name = payload["name"] as? String ?? "anix-export.json"
      let text = payload["text"] as? String ?? ""
      saveFile(name: name, text: text)
    case "clearWebCache":
      clearWebCache()
    case "refreshStorageInfo":
      evalJS("window.__anixIosStorageInfo = \(readStorageInfoJSON());")
    case "socialAuth":
      let id = payload["id"] as? Int ?? 0
      let req = (payload["req"] as? [String: Any]) ?? [:]
      startSocialAuth(id: id, req: req)
    case "cancelSocialAuth":
      authSession?.cancel()
      authSession = nil
      socialModal?.cancel()
      socialModal = nil
    case "setPlayer":
      let open = payload["open"] as? Bool ?? false
      let rotate = payload["rotate"] as? Bool ?? false
      updatePlayerMode(open: open, allowRotate: rotate)
    case "setPlaying":
      let playing = payload["playing"] as? Bool ?? false
      UIApplication.shared.isIdleTimerDisabled = playing
    case "lockOrientation":
      let locked = payload["locked"] as? Bool ?? false
      updateOrientationLock(locked)
    case "setTheme":
      let dark = payload["dark"] as? Bool ?? true
      isDarkTheme = dark
      let bg = dark
        ? UIColor(red: 18/255, green: 18/255, blue: 18/255, alpha: 1)
        : UIColor(red: 245/255, green: 245/255, blue: 245/255, alpha: 1)
      view.backgroundColor = bg
      webView?.backgroundColor = .clear
      webView?.scrollView.backgroundColor = bg
      setNeedsStatusBarAppearanceUpdate()
    case "consumeDeepLink":
      if let link = pendingDeepLink {
        pendingDeepLink = nil
        evalJS("window.__anixResolveDeepLink && window.__anixResolveDeepLink(\(jsString(link)))")
      } else {
        evalJS("window.__anixResolveDeepLink && window.__anixResolveDeepLink(null)")
      }
    case "log":
      if let msg = payload["msg"] as? String {
        logger.debug("\(msg, privacy: .public)")
      }
    default:
      break
    }
  }

  // MARK: - Native Capabilities

  private func triggerHaptic(_ kind: String) {
    switch kind {
    case "tick", "select":
      let gen = UISelectionFeedbackGenerator()
      gen.selectionChanged()
    case "success":
      let gen = UINotificationFeedbackGenerator()
      gen.notificationOccurred(.success)
    case "error", "reject":
      let gen = UINotificationFeedbackGenerator()
      gen.notificationOccurred(.error)
    case "heavy", "long":
      let gen = UIImpactFeedbackGenerator(style: .medium)
      gen.impactOccurred()
    default:
      let gen = UIImpactFeedbackGenerator(style: .light)
      gen.impactOccurred()
    }
  }

  private func openExternalURL(_ url: URL) {
    if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
      let safari = SFSafariViewController(url: url)
      safari.preferredBarTintColor = isDarkTheme ? UIColor(red: 18/255, green: 18/255, blue: 18/255, alpha: 1) : .white
      safari.preferredControlTintColor = UIColor(red: 240/255, green: 78/255, blue: 92/255, alpha: 1)
      present(safari, animated: true)
    } else {
      UIApplication.shared.open(url)
    }
  }

  private func shareText(_ text: String) {
    guard !text.isEmpty else { return }
    let ac = UIActivityViewController(activityItems: [text], applicationActivities: nil)
    if let pop = ac.popoverPresentationController {
      pop.sourceView = view
      pop.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
    }
    present(ac, animated: true)
  }

  private var exportQueue: [URL] = []

  private func measureDirBytes(_ url: URL) -> Int64 {
    let fm = FileManager.default
    var total: Int64 = 0
    guard let e = fm.enumerator(at: url, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey], options: [.skipsHiddenFiles]) else { return 0 }
    for case let item as URL in e {
      if let rv = try? item.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]), rv.isRegularFile == true {
        total += Int64(max(0, rv.fileSize ?? 0))
      }
    }
    return total
  }

  private func readStorageInfoJSON() -> String {
    let homeURL = URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
    var freeBytes: Int64 = -1
    var totalBytes: Int64 = -1
    if let vals = try? homeURL.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeTotalCapacityKey]) {
      if let avail = vals.volumeAvailableCapacityForImportantUsage { freeBytes = max(0, avail) }
      if let cap = vals.volumeTotalCapacity { totalBytes = Int64(max(0, cap)) }
    }
    if freeBytes < 0 || totalBytes < 0 {
      if let attrs = try? FileManager.default.attributesOfFileSystem(forPath: NSHomeDirectory()) {
        if freeBytes < 0, let f = attrs[.systemFreeSize] as? NSNumber { freeBytes = max(0, f.int64Value) }
        if totalBytes < 0, let t = attrs[.systemSize] as? NSNumber { totalBytes = max(0, t.int64Value) }
      }
    }
    if freeBytes < 0 { return "null" }
    let usedBytes = measureDirBytes(homeURL.appendingPathComponent("Library/WebKit", isDirectory: true))
      + measureDirBytes(homeURL.appendingPathComponent("Library/Caches", isDirectory: true))
    let totalPart = totalBytes > 0 ? "\(totalBytes)" : "null"
    return "{\"free\":\(freeBytes),\"total\":\(totalPart),\"used\":\(usedBytes)}"
  }

  private func presentExportPicker(tempUrl: URL) {
    if presentedViewController != nil || exportTempURL != nil {
      exportQueue.append(tempUrl)
      return
    }
    exportTempURL = tempUrl
    let picker = UIDocumentPickerViewController(forExporting: [tempUrl], asCopy: true)
    picker.delegate = self
    present(picker, animated: true)
  }

  private func saveFile(name: String, text: String) {
    let rawBase = (name.replacingOccurrences(of: "\\", with: "/") as NSString).lastPathComponent
    let stem = (rawBase.isEmpty || rawBase == "." || rawBase == "..") ? "navix-export.json" : rawBase
    let unique = "\(String(UUID().uuidString.prefix(8)))-\(stem)"
    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(unique)
    do {
      try text.write(to: tmp, atomically: true, encoding: .utf8)
      presentExportPicker(tempUrl: tmp)
    } catch {
      try? FileManager.default.removeItem(at: tmp)
      evalJS("window.__anixSaved && window.__anixSaved(false)")
    }
  }

  private func flushNextExportIfNeeded() {
    guard !exportQueue.isEmpty, presentedViewController == nil, exportTempURL == nil else { return }
    let next = exportQueue.removeFirst()
    presentExportPicker(tempUrl: next)
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    cleanupExportTemp()
    evalJS("window.__anixSaved && window.__anixSaved(true)")
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in self?.flushNextExportIfNeeded() }
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    cleanupExportTemp()
    evalJS("window.__anixSaved && window.__anixSaved(false)")
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in self?.flushNextExportIfNeeded() }
  }

  private func cleanupExportTemp() {
    if let url = exportTempURL {
      try? FileManager.default.removeItem(at: url)
      exportTempURL = nil
    }
  }

  private func clearWebCache() {
    let types: Set<String> = [WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache, WKWebsiteDataTypeFetchCache]
    WKWebsiteDataStore.default().removeData(ofTypes: types, modifiedSince: .distantPast) { [weak self] in
      self?.evalJS("window.__anixCacheCleared && window.__anixCacheCleared(0)")
    }
  }

  private static let allowedOAuthHosts: Set<String> = [
    "oauth.telegram.org",
    "id.vk.ru",
    "oauth.yandex.ru",
  ]

  private func finishSocialAuth(id: Int, payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          let jsonStr = String(data: data, encoding: .utf8) else {
      evalJS("window.__anixSocialDone && window.__anixSocialDone(\(id), { ok: false, error: 'Ошибка входа' })")
      return
    }
    evalJS("window.__anixSocialDone && window.__anixSocialDone(\(id), \(jsonStr))")
  }

  private func handleSocialCallback(id: Int, callbackURL: URL, tokenInFragment: Bool) {
    var queryMap: [String: String] = [:]
    if let items = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false)?.queryItems {
      for item in items {
        if let value = item.value { queryMap[item.name] = value }
      }
    }
    var fragMap: [String: String] = [:]
    if let frag = callbackURL.fragment, !frag.isEmpty,
       let items = URLComponents(string: "x://x?\(frag)")?.queryItems {
      for item in items {
        if let value = item.value { fragMap[item.name] = value }
      }
    }
    func param(_ key: String) -> String? {
      queryMap[key] ?? fragMap[key]
    }
    if tokenInFragment, let accessToken = param("access_token"), !accessToken.isEmpty {
      finishSocialAuth(id: id, payload: [
        "ok": true,
        "params": [
          "access_token": accessToken,
          "state": param("state") ?? "",
        ],
      ])
      return
    }
    if let code = param("code"), !code.isEmpty {
      finishSocialAuth(id: id, payload: [
        "ok": true,
        "params": [
          "code": code,
          "device_id": param("device_id") ?? "",
          "state": param("state") ?? "",
        ],
      ])
      return
    }
    if let err = param("error"), !err.isEmpty {
      finishSocialAuth(id: id, payload: ["ok": false, "error": param("error_description") ?? err])
      return
    }
    finishSocialAuth(id: id, payload: ["ok": false, "error": "Не удалось получить код авторизации"])
  }

  private func startSocialAuth(id: Int, req: [String: Any]) {
    guard let urlStr = req["url"] as? String,
          let url = URL(string: urlStr),
          url.scheme?.lowercased() == "https",
          let host = url.host?.lowercased(),
          WebViewController.allowedOAuthHosts.contains(host) else {
      finishSocialAuth(id: id, payload: ["ok": false, "error": "Некорректный адрес авторизации"])
      return
    }
    let redirectScheme = (req["redirectScheme"] as? String) ?? ""
    let redirectHost = (req["redirectHost"] as? String) ?? ""
    let redirectPrefix = (req["redirectPrefix"] as? String) ?? ""
    let tokenInFragment = (req["tokenInFragment"] as? Bool) ?? false
    let provider = (req["provider"] as? String) ?? ""

    authSession?.cancel()
    authSession = nil
    socialModal?.cancel()
    socialModal = nil

    if !redirectScheme.isEmpty {
      let session = ASWebAuthenticationSession(url: url, callbackURLScheme: redirectScheme) { [weak self] callbackURL, error in
        guard let self = self else { return }
        self.authSession = nil
        if let callbackURL = callbackURL {
          self.handleSocialCallback(id: id, callbackURL: callbackURL, tokenInFragment: tokenInFragment)
        } else {
          let canceled = (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin
          let msg = canceled ? "canceled" : (error?.localizedDescription ?? "Ошибка входа")
          self.finishSocialAuth(id: id, payload: ["ok": false, "error": msg])
        }
      }
      session.presentationContextProvider = self
      session.prefersEphemeralWebBrowserSession = false
      self.authSession = session
      session.start()
      return
    }

    let names: [String: String] = ["telegram": "Telegram", "vk": "ВКонтакте", "yandex": "Яндекс"]
    let title = names[provider].map { "Вход через \($0)" } ?? "Вход"
    let modal = SocialAuthViewController(
      startURL: url,
      redirectHost: redirectHost,
      redirectScheme: redirectScheme,
      redirectPrefix: redirectPrefix,
      isDark: isDarkTheme,
      title: title
    ) { [weak self] callbackURL, err in
      guard let self = self else { return }
      self.socialModal = nil
      if let callbackURL = callbackURL {
        self.handleSocialCallback(id: id, callbackURL: callbackURL, tokenInFragment: tokenInFragment)
      } else {
        self.finishSocialAuth(id: id, payload: ["ok": false, "error": err ?? "canceled"])
      }
    }
    self.socialModal = modal
    present(modal, animated: true)
  }

  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    view.window ?? ASPresentationAnchor()
  }

  private func updatePlayerMode(open: Bool, allowRotate: Bool) {
    isPlayerOpen = open
    allowPortraitInPlayer = allowRotate
    if !open {
      orientationLocked = false
      UIApplication.shared.isIdleTimerDisabled = false
    }
    setNeedsStatusBarAppearanceUpdate()
    setNeedsUpdateOfHomeIndicatorAutoHidden()
    applyOrientationUpdate()
  }

  private func updateOrientationLock(_ locked: Bool) {
    orientationLocked = locked
    if locked {
      switch view.window?.windowScene?.interfaceOrientation {
      case .landscapeLeft: lockedMask = .landscapeLeft
      case .landscapeRight: lockedMask = .landscapeRight
      case .portraitUpsideDown: lockedMask = .portraitUpsideDown
      default: lockedMask = .portrait
      }
    }
    applyOrientationUpdate()
  }

  private func applyOrientationUpdate() {
    if #available(iOS 16.0, *) {
      setNeedsUpdateOfSupportedInterfaceOrientations()
      if let ws = view.window?.windowScene {
        let prefs = UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: supportedInterfaceOrientations)
        ws.requestGeometryUpdate(prefs) { _ in }
      }
    } else {
      UIViewController.attemptRotationToDeviceOrientation()
    }
  }

  private func evalJS(_ code: String) {
    DispatchQueue.main.async { [weak self] in
      self?.webView?.evaluateJavaScript(code, completionHandler: nil)
    }
  }

  private func jsString(_ str: String) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: [str]),
          let arr = String(data: data, encoding: .utf8),
          arr.count >= 2 else {
      return "\"\""
    }
    return String(arr.dropFirst().dropLast())
  }
}

private final class SocialAuthViewController: UIViewController, WKNavigationDelegate {
  private let startURL: URL
  private let redirectHost: String
  private let redirectScheme: String
  private let redirectPrefix: String
  private let isDark: Bool
  private let headerTitle: String
  private let onDone: (URL?, String?) -> Void
  private var finished = false
  private var webView: WKWebView!

  init(
    startURL: URL,
    redirectHost: String,
    redirectScheme: String,
    redirectPrefix: String,
    isDark: Bool,
    title: String,
    onDone: @escaping (URL?, String?) -> Void
  ) {
    self.startURL = startURL
    self.redirectHost = redirectHost
    self.redirectScheme = redirectScheme
    self.redirectPrefix = redirectPrefix
    self.isDark = isDark
    self.headerTitle = title
    self.onDone = onDone
    super.init(nibName: nil, bundle: nil)
    modalPresentationStyle = .pageSheet
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    let bg = isDark ? UIColor(red: 0x12 / 255.0, green: 0x12 / 255.0, blue: 0x12 / 255.0, alpha: 1) : .white
    let fg: UIColor = isDark ? .white : UIColor(red: 0x21 / 255.0, green: 0x21 / 255.0, blue: 0x21 / 255.0, alpha: 1)
    view.backgroundColor = bg

    let bar = UIView()
    bar.backgroundColor = bg
    bar.translatesAutoresizingMaskIntoConstraints = false

    let closeBtn = UIButton(type: .system)
    closeBtn.setTitle("Закрыть", for: .normal)
    closeBtn.setTitleColor(fg, for: .normal)
    closeBtn.addTarget(self, action: #selector(closeTapped), for: .touchUpInside)
    closeBtn.translatesAutoresizingMaskIntoConstraints = false

    let titleLabel = UILabel()
    titleLabel.text = headerTitle
    titleLabel.font = .systemFont(ofSize: 17, weight: .semibold)
    titleLabel.textColor = fg
    titleLabel.textAlignment = .center
    titleLabel.translatesAutoresizingMaskIntoConstraints = false

    bar.addSubview(closeBtn)
    bar.addSubview(titleLabel)

    let cfg = WKWebViewConfiguration()
    cfg.websiteDataStore = .nonPersistent()
    webView = WKWebView(frame: .zero, configuration: cfg)
    webView.navigationDelegate = self
    webView.translatesAutoresizingMaskIntoConstraints = false

    view.addSubview(bar)
    view.addSubview(webView)

    NSLayoutConstraint.activate([
      bar.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
      bar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      bar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      bar.heightAnchor.constraint(equalToConstant: 48),

      closeBtn.leadingAnchor.constraint(equalTo: bar.leadingAnchor, constant: 16),
      closeBtn.centerYAnchor.constraint(equalTo: bar.centerYAnchor),

      titleLabel.centerXAnchor.constraint(equalTo: bar.centerXAnchor),
      titleLabel.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
      titleLabel.leadingAnchor.constraint(greaterThanOrEqualTo: closeBtn.trailingAnchor, constant: 8),
      titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: bar.trailingAnchor, constant: -16),

      webView.topAnchor.constraint(equalTo: bar.bottomAnchor),
      webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
    ])

    webView.load(URLRequest(url: startURL))
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    if !finished && isBeingDismissed {
      finished = true
      onDone(nil, "canceled")
    }
  }

  func cancel() {
    finish(url: nil, error: "canceled")
  }

  @objc private func closeTapped() {
    finish(url: nil, error: "canceled")
  }

  private func matchesRedirect(_ url: URL) -> Bool {
    let raw = url.absoluteString
    let matchHost = !redirectHost.isEmpty && url.host?.lowercased() == redirectHost.lowercased()
    let matchScheme = !redirectScheme.isEmpty && url.scheme?.lowercased() == redirectScheme.lowercased()
    let matchPrefix = !redirectPrefix.isEmpty && raw.hasPrefix(redirectPrefix)
    return matchHost || matchScheme || matchPrefix
  }

  private func finish(url: URL?, error: String?) {
    guard !finished else { return }
    finished = true
    DispatchQueue.main.async { [weak self] in
      guard let self = self else { return }
      self.webView?.stopLoading()
      if self.presentingViewController != nil {
        self.dismiss(animated: true) {
          self.onDone(url, error)
        }
      } else {
        self.onDone(url, error)
      }
    }
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.allow)
      return
    }
    if matchesRedirect(url) {
      finish(url: url, error: nil)
      decisionHandler(.cancel)
      return
    }
    if let scheme = url.scheme?.lowercased(), scheme != "http", scheme != "https" {
      UIApplication.shared.open(url, options: [:], completionHandler: nil)
      decisionHandler(.cancel)
      return
    }
    decisionHandler(.allow)
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    if let nsErr = error as NSError?,
       let failing = nsErr.userInfo[NSURLErrorFailingURLErrorKey] as? URL,
       matchesRedirect(failing) {
      finish(url: failing, error: nil)
    }
  }
}

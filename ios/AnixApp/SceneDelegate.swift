import UIKit

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  private var webVC: WebViewController?

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    let vc = WebViewController()
    self.webVC = vc

    if let url = connectionOptions.urlContexts.first?.url {
      vc.receiveDeepLink(url.absoluteString)
    } else if let activity = connectionOptions.userActivities.first(where: { $0.activityType == NSUserActivityTypeBrowsingWeb }),
              let url = activity.webpageURL {
      vc.receiveDeepLink(url.absoluteString)
    }

    let win = UIWindow(windowScene: windowScene)
    win.backgroundColor = UIColor(red: 18/255, green: 18/255, blue: 18/255, alpha: 1)
    win.rootViewController = vc
    win.makeKeyAndVisible()
    self.window = win
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    guard let url = URLContexts.first?.url else { return }
    webVC?.receiveDeepLink(url.absoluteString)
  }

  func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    if userActivity.activityType == NSUserActivityTypeBrowsingWeb, let url = userActivity.webpageURL {
      webVC?.receiveDeepLink(url.absoluteString)
    }
  }

  func sceneDidEnterBackground(_ scene: UIScene) {
    webVC?.handleDidEnterBackground()
  }

  func sceneWillEnterForeground(_ scene: UIScene) {
    webVC?.handleForegroundResume(force: true)
  }

  func sceneDidBecomeActive(_ scene: UIScene) {
    webVC?.handleForegroundResume()
  }
}

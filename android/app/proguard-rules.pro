# R8 / ProGuard rules for NavixOne Android release builds

# Keep JavaScriptInterface bridge methods called from WebView JS
-keepclassmembers class com.arigandores.anix.** {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface,AnnotationDefault,*Annotation*,Signature,InnerClasses,EnclosingMethod

# Keep reflection-invoked AppOpsManager / MIUI checks and JobService / Activity components
-keep class com.arigandores.anix.MainActivity { *; }
-keep class com.arigandores.anix.MainActivity$Bridge { *; }
-keep class com.arigandores.anix.NotifyJob { *; }
-keep class com.arigandores.anix.LocalServer { *; }
-keep class com.arigandores.anix.SocialAuth { *; }
-keep class com.arigandores.anix.Updater { *; }

# OkHttp 5 / Okio optional platform dependencies not present on Android
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn javax.annotation.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
-dontwarn org.codehaus.mojo.animal_sniffer.IgnoreJRERequirement

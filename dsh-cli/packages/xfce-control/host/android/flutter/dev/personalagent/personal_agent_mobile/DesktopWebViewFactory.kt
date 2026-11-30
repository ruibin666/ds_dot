package dev.personalagent.personal_agent_mobile

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.view.WindowManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.graphics.Color
import android.view.View
import android.view.inputmethod.InputMethodManager
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.JavascriptInterface
import java.io.File
import android.os.SystemClock
import android.webkit.WebViewClient
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugin.common.StandardMessageCodec
import io.flutter.plugin.platform.PlatformView
import io.flutter.plugin.platform.PlatformViewFactory

/**
 * Lightweight native Android WebView PlatformView for hosting the embedded noVNC
 * XFCE desktop viewport with zero external pub dependencies.
 */
class DesktopWebViewFactory(
    private val messenger: BinaryMessenger,
    private val activity: Activity,
) : PlatformViewFactory(StandardMessageCodec.INSTANCE) {
    override fun create(context: Context, viewId: Int, args: Any?): PlatformView {
        val params = args as? Map<*, *>
        val initialUrl = params?.get("url") as? String
        return DesktopWebViewPlatformView(context, messenger, viewId, initialUrl, activity)
    }
}

@SuppressLint("SetJavaScriptEnabled")
private class DesktopWebViewPlatformView(
    private val context: Context,
    messenger: BinaryMessenger,
    viewId: Int,
    initialUrl: String?,
    private val activity: Activity,
) : PlatformView, MethodChannel.MethodCallHandler {

    private val oldSoftInputMode = activity.window.attributes.softInputMode
    private val mobileView = initialUrl?.contains("/cloud-computer.html") == true
    private val channel = MethodChannel(messenger, "dev.personalagent/desktop_webview_$viewId")
    private val webView = WebView(context).apply {
        setBackgroundColor(Color.parseColor("#0F172A"))
        isFocusable = true
        isFocusableInTouchMode = true
        settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = true
            displayZoomControls = false
            cacheMode = WebSettings.LOAD_NO_CACHE
            mediaPlaybackRequiresUserGesture = false
        }
        webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest): WebResourceResponse? {
                if (mobileView && request.url.host == "127.0.0.1" && request.url.path == "/cloud-computer.html") {
                    return WebResourceResponse("text/html", "UTF-8", context.assets.open("cloud-computer.html"))
                }
                return super.shouldInterceptRequest(view, request)
            }
        }
        webChromeClient = WebChromeClient()
    }

    private val activityBridge = object {
        private var lastActivity = 0L
        @JavascriptInterface
        @Synchronized
        fun touch() {
            val now = SystemClock.elapsedRealtime()
            if (now - lastActivity < 1000) return
            lastActivity = now
            runCatching {
                val file = File(context.filesDir, "dsh-home/runtime/desktop-activity")
                file.parentFile?.mkdirs()
                file.writeText(System.currentTimeMillis().toString())
            }
        }
    }

    init {
        if (mobileView) webView.addJavascriptInterface(activityBridge, "DesktopActivity")
        if (mobileView) activity.window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING)
        channel.setMethodCallHandler(this)
        if (!initialUrl.isNullOrBlank()) {
            webView.loadUrl(initialUrl)
        }
    }

    override fun getView(): View = webView

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "loadUrl" -> {
                val url = call.argument<String>("url")
                if (!url.isNullOrBlank()) {
                    webView.loadUrl(url)
                }
                result.success(true)
            }
            "reload" -> {
                webView.reload()
                result.success(true)
            }
            "focusInput" -> {
                webView.requestFocus()
                val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
                if (mobileView) {
                    webView.evaluateJavascript("window.cloudKeyboard && window.cloudKeyboard()") {
                        imm?.showSoftInput(webView, InputMethodManager.SHOW_IMPLICIT)
                    }
                } else {
                    imm?.showSoftInput(webView, InputMethodManager.SHOW_IMPLICIT)
                }
                result.success(true)
            }
            else -> result.notImplemented()
        }
    }

    override fun dispose() {
        if (mobileView) {
            (context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager)?.hideSoftInputFromWindow(webView.windowToken, 0)
            activity.window.setSoftInputMode(oldSoftInputMode)
        }
        channel.setMethodCallHandler(null)
        webView.stopLoading()
        webView.destroy()
    }
}

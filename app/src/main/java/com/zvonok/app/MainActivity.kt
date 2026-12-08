package com.zvonok.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject

class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private lateinit var bridge: SipBridge
    private var pendingAutoAnswerId = 0

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { bridge.onPermissionsResult() }

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        showOverLockScreen()
        ensureFullScreenIntentAccess()

        val assetLoader = WebViewAssetLoader.Builder()
            .setDomain("appassets.androidplatform.net")
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this)
        setContentView(webView)

        bridge = SipBridge(this.applicationContext) { event ->
            runOnUiThread {
                val js = "window.__androidSipEvent && window.__androidSipEvent(" +
                    JSONObject.quote(event.toString()) + ");"
                webView.evaluateJavascript(js, null)
            }
        }

        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = true
        webView.settings.mediaPlaybackRequiresUserGesture = false
        webView.settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        webView.settings.allowFileAccess = false
        webView.settings.allowContentAccess = false
        // Уважать <meta name="viewport">, иначе интерфейс рисуется с
        // десктопной шириной и не помещается на экране телефона.
        webView.settings.useWideViewPort = true
        webView.settings.loadWithOverviewMode = true
        webView.settings.setSupportZoom(false)
        webView.settings.builtInZoomControls = false
        webView.webChromeClient = WebChromeClient()
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)

            override fun onPageFinished(view: WebView, url: String) {
                super.onPageFinished(view, url)
                refreshFrontend()
                val autoId = pendingAutoAnswerId
                if (autoId > 0) {
                    pendingAutoAnswerId = 0
                    view.evaluateJavascript(
                        "window.__zvonokAnswerIncoming && window.__zvonokAnswerIncoming($autoId);",
                        null,
                    )
                }
            }
        }
        webView.addJavascriptInterface(AndroidBridge(), "AndroidSip")

        handleIntent(intent)
        ensurePermissions()
        // file:// блокирует ES-модули в WebView — раздаём assets через https.
        webView.loadUrl("https://appassets.androidplatform.net/assets/frontend/index.html")
    }

    /** Входящий звонок должен поднимать окно поверх блокировки и других приложений. */
    private fun showOverLockScreen() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                    WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON,
            )
        }
    }

    /**
     * Android 14+ по умолчанию запрещает full-screen intent приложениям,
     * которые не являются звонилкой в Play Store. Показываем один раз, где это
     * включить, иначе окно входящего не поднимется поверх других приложений.
     */
    private fun ensureFullScreenIntentAccess() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.canUseFullScreenIntent()) return

        val prefs = getSharedPreferences("zvonok", MODE_PRIVATE)
        if (prefs.getBoolean("fsi_prompt_shown", false)) return
        prefs.edit().putBoolean("fsi_prompt_shown", true).apply()

        AlertDialog.Builder(this)
            .setTitle("Звонки поверх экрана")
            .setMessage(
                "Чтобы входящий звонок открывался поверх других приложений и на " +
                    "экране блокировки, разрешите ZvonOK полноэкранные уведомления.",
            )
            .setPositiveButton("Открыть настройки") { _, _ ->
                try {
                    startActivity(
                        Intent(
                            Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                            Uri.parse("package:$packageName"),
                        ),
                    )
                } catch (_: Exception) {
                }
            }
            .setNegativeButton("Позже", null)
            .show()
    }

    private fun handleIntent(intent: Intent?) {
        if (intent == null) return
        if (intent.getBooleanExtra(IncomingCallNotifier.EXTRA_AUTO_ANSWER, false)) {
            pendingAutoAnswerId =
                intent.getIntExtra(IncomingCallNotifier.EXTRA_CALL_ID, 0)
            intent.removeExtra(IncomingCallNotifier.EXTRA_AUTO_ANSWER)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
        val autoId = pendingAutoAnswerId
        if (autoId > 0) {
            pendingAutoAnswerId = 0
            webView.postDelayed({
                webView.evaluateJavascript(
                    "window.__zvonokAnswerIncoming && window.__zvonokAnswerIncoming($autoId);",
                    null,
                )
            }, 400)
        } else {
            refreshFrontend()
        }
    }

    override fun onResume() {
        super.onResume()
        refreshFrontend()
    }

    private fun refreshFrontend() {
        webView.post {
            webView.evaluateJavascript(
                "window.__zvonokRefresh && window.__zvonokRefresh();",
                null,
            )
        }
    }

    private fun ensurePermissions() {
        val needed = listOf(
            Manifest.permission.RECORD_AUDIO,
            Manifest.permission.POST_NOTIFICATIONS,
        ).filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (needed.isNotEmpty()) permissionLauncher.launch(needed.toTypedArray())
    }

    override fun onDestroy() {
        bridge.destroy()
        webView.destroy()
        super.onDestroy()
    }

    inner class AndroidBridge {
        @JavascriptInterface
        fun request(cmd: String, payload: String?): String {
            return try {
                val req = JSONObject(cmd)
                val action = req.optString("action")
                val body = if (!payload.isNullOrBlank()) {
                    JSONObject(payload)
                } else {
                    req.optJSONObject("body") ?: JSONObject()
                }
                bridge.handle(action, body).toString()
            } catch (e: Exception) {
                JSONObject()
                    .put("ok", false)
                    .put("error", e.message ?: "error")
                    .toString()
            }
        }

        @JavascriptInterface
        fun exit() {
            runOnUiThread {
                finishAndRemoveTask()
            }
        }
    }
}

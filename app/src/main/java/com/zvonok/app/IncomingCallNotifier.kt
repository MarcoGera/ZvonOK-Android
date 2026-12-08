package com.zvonok.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

/**
 * Входящий звонок «как на обычном телефоне»: системная мелодия, вибрация,
 * пробуждение экрана и full-screen уведомление поверх других приложений.
 */
class IncomingCallNotifier(private val context: Context) {
    companion object {
        const val CHANNEL_ID = "zvonok_incoming_calls"
        const val NOTIFICATION_ID = 1001
        const val ACTION_OPEN = "com.zvonok.app.OPEN_INCOMING"
        const val ACTION_DECLINE = "com.zvonok.app.DECLINE_CALL"
        const val EXTRA_CALL_ID = "call_id"
        const val EXTRA_AUTO_ANSWER = "auto_answer"
        private const val RING_TIMEOUT_MS = 60_000L
    }

    private val manager =
        context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    private val handler = Handler(Looper.getMainLooper())
    private var player: MediaPlayer? = null
    private var vibrator: Vibrator? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var activeCallId: Int? = null

    private val timeout = Runnable { stop() }

    init {
        createChannel()
    }

    private fun createChannel() {
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Входящие звонки",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "Звонки ZvonOK"
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            setSound(null, null) // мелодию играет MediaPlayer, чтобы она повторялась
            enableVibration(false)
            setShowBadge(true)
        }
        manager.createNotificationChannel(channel)
    }

    fun start(callId: Int, name: String, number: String) {
        // Колбэк IncomingReceived может прийти несколько раз: не начинаем
        // мелодию и вибрацию заново для того же звонка.
        if (activeCallId == callId && player != null) return
        activeCallId = callId
        startRingtone()
        startVibration()
        acquireWakeLock()
        showNotification(callId, name, number)
        handler.removeCallbacks(timeout)
        handler.postDelayed(timeout, RING_TIMEOUT_MS)
    }

    /** [callId] == null останавливает всё; иначе — только звонок с этим id. */
    fun stop(callId: Int? = null) {
        if (callId != null && activeCallId != null && activeCallId != callId) return
        activeCallId = null
        handler.removeCallbacks(timeout)
        stopRingtone()
        stopVibration()
        releaseWakeLock()
        try {
            manager.cancel(NOTIFICATION_ID)
        } catch (_: Exception) {
        }
    }

    private fun startRingtone() {
        if (player != null) return
        val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        // В беззвучном и вибро-режиме мелодия не играет — только вибрация.
        if (audio.ringerMode != AudioManager.RINGER_MODE_NORMAL) return

        val uri: Uri = try {
            RingtoneManager.getActualDefaultRingtoneUri(
                context,
                RingtoneManager.TYPE_RINGTONE,
            ) ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
        } catch (_: Exception) {
            null
        } ?: return

        try {
            player = MediaPlayer().apply {
                setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build(),
                )
                setDataSource(context, uri)
                isLooping = true
                prepare()
                start()
            }
        } catch (_: Exception) {
            player?.release()
            player = null
        }
    }

    private fun stopRingtone() {
        try {
            player?.stop()
        } catch (_: Exception) {
        }
        try {
            player?.release()
        } catch (_: Exception) {
        }
        player = null
    }

    @Suppress("DEPRECATION")
    private fun startVibration() {
        val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        if (audio.ringerMode == AudioManager.RINGER_MODE_SILENT) return

        val vib = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            (context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)
                ?.defaultVibrator
        } else {
            context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
        if (vib == null || !vib.hasVibrator()) return

        vibrator = vib
        val pattern = longArrayOf(0, 800, 800)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            vib.vibrate(VibrationEffect.createWaveform(pattern, 0))
        } else {
            vib.vibrate(pattern, 0)
        }
    }

    private fun stopVibration() {
        try {
            vibrator?.cancel()
        } catch (_: Exception) {
        }
        vibrator = null
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = power.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "ZvonOK:IncomingCall",
        ).apply {
            setReferenceCounted(false)
            acquire(RING_TIMEOUT_MS + 15_000L)
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {
        }
        wakeLock = null
    }

    private fun showNotification(callId: Int, name: String, number: String) {
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val launchFlags = Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_CLEAR_TOP or
            Intent.FLAG_ACTIVITY_SINGLE_TOP

        val openIntent = Intent(context, MainActivity::class.java).apply {
            action = ACTION_OPEN
            flags = launchFlags
            putExtra(EXTRA_CALL_ID, callId)
        }
        val openPending = PendingIntent.getActivity(context, 1001, openIntent, piFlags)

        val answerIntent = Intent(context, MainActivity::class.java).apply {
            action = ACTION_OPEN
            flags = launchFlags
            putExtra(EXTRA_CALL_ID, callId)
            putExtra(EXTRA_AUTO_ANSWER, true)
        }
        val answerPending = PendingIntent.getActivity(context, 1002, answerIntent, piFlags)

        val declineIntent = Intent(context, CallActionReceiver::class.java).apply {
            action = ACTION_DECLINE
            putExtra(EXTRA_CALL_ID, callId)
        }
        val declinePending = PendingIntent.getBroadcast(context, 1003, declineIntent, piFlags)

        val title = when {
            name.isBlank() || name == number -> "Входящий звонок"
            else -> "Входящий: $name"
        }
        val text = when {
            number.isNotBlank() && name.isNotBlank() && name != number -> number
            number.isNotBlank() -> number
            else -> "ZvonOK"
        }

        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_call)
            .setContentTitle(title)
            .setContentText(text)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setOnlyAlertOnce(true)
            .setFullScreenIntent(openPending, true)
            .setContentIntent(openPending)
            .addAction(R.drawable.ic_call, "Ответить", answerPending)
            .addAction(R.drawable.ic_call_end, "Отклонить", declinePending)
            .build()

        try {
            NotificationManagerCompat.from(context).notify(NOTIFICATION_ID, notification)
        } catch (_: SecurityException) {
        }
    }
}

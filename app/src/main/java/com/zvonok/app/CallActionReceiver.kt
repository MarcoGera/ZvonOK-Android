package com.zvonok.app

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Кнопка «Отклонить» на уведомлении входящего звонка. */
class CallActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != IncomingCallNotifier.ACTION_DECLINE) return
        val id = intent.getIntExtra(IncomingCallNotifier.EXTRA_CALL_ID, 0)
        if (id > 0) SipBridge.instance?.declineFromExternal(id)
        (context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager)
            ?.cancel(IncomingCallNotifier.NOTIFICATION_ID)
    }
}

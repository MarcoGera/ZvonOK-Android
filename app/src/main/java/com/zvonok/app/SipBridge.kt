package com.zvonok.app

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import org.linphone.core.*
import java.io.File
import java.util.concurrent.ConcurrentHashMap

class SipBridge(
    private val context: Context,
    private val emit: (JSONObject) -> Unit,
) : CoreListenerStub() {
    companion object {
        @Volatile
        var instance: SipBridge? = null
    }

    private var core: Core? = null
    private var settings: JSONObject = defaultSettings()
    private var lastConfigKey = ""

    private val callIds = ConcurrentHashMap<String, Int>()
    private val callsById = ConcurrentHashMap<Int, Call>()
    private val startedAt = ConcurrentHashMap<Int, Long>()
    private val answeredAt = ConcurrentHashMap<Int, Long>()
    private val endedAt = ConcurrentHashMap<Int, Long>()
    private val purposes = ConcurrentHashMap<Int, String>()
    private val parents = ConcurrentHashMap<Int, Int>()
    private val transferTargets = ConcurrentHashMap<Int, String>()
    private val transferModes = ConcurrentHashMap<Int, String>()
    private var nextId = 1

    private val powerManager get() = context.getSystemService(Context.POWER_SERVICE) as android.os.PowerManager
    private var proximityWakeLock: android.os.PowerManager.WakeLock? = null

    private fun hasActiveCall(): Boolean = callsById.values.any { c ->
        val s = c.state
        // Только установленный разговор/удержание: при входящем до ответа экран должен
        // оставаться видимым для кнопок Принять/Отклонить.
        s == Call.State.Connected || s == Call.State.StreamsRunning ||
            s == Call.State.Updating || s == Call.State.Paused ||
            s == Call.State.Pausing || s == Call.State.PausedByRemote
    }

    private fun syncProximityLock() {
        val need = hasActiveCall()
        val wl = proximityWakeLock ?: run {
            if (!powerManager.isWakeLockLevelSupported(android.os.PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) return
            powerManager.newWakeLock(android.os.PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "ZvonOK:Proximity").apply {
                setReferenceCounted(false)
            }.also { proximityWakeLock = it }
        }
        try {
            if (need && !wl.isHeld) wl.acquire() else if (!need && wl.isHeld) wl.release()
        } catch (_: Exception) {
        }
    }

    private val historyFile = File(context.filesDir, "calls.jsonl")
    private val notifier = IncomingCallNotifier(context)
    private var registrationCode = 0
    private var registrationStatus = ""

    init {
        try {
            val factory = Factory.instance()
            factory.setDebugMode(false, "ZvonOK")
            val linphoneDir = File(context.filesDir, "linphone")
            linphoneDir.mkdirs()
            factory.setCacheDir(context.cacheDir.absolutePath)
            factory.setConfigDir(linphoneDir.absolutePath)
            factory.setDataDir(linphoneDir.absolutePath)

            val config = factory.createConfig(null)
            val newCore = factory.createCoreWithConfig(config, context)
            core = newCore
            newCore.addListener(this)
            loadSettings()
            applyTransports()
            // Мелодию и вибрацию входящего играет IncomingCallNotifier:
            // встроенный рингтон Linphone здесь не слышен и не будит экран.
            newCore.isNativeRingingEnabled = false
            newCore.start()
            instance = this
            applySettings(force = true)
        } catch (e: Exception) {
            emitToast("Ошибка запуска SIP: ${e.message}", "error")
        }
    }

    fun onPermissionsResult() {
        applyAudioSettings()
    }

    fun handle(action: String, body: JSONObject): JSONObject {
        return try {
            when (action) {
                "GET /api/health" -> ok(JSONObject().put("ok", true).put("error", JSONObject.NULL).put("starting", false))
                "GET /api/state" -> ok(statePayload())
                "GET /api/devices" -> ok(devicesPayload())
                "GET /api/history" -> ok(readHistory(body.optLong("since", 0), body.optInt("limit", 1000)))
                "POST /api/settings" -> ok(saveSettings(body))
                "POST /api/connect" -> {
                    updateUi(mapOf("offline" to false))
                    applySettings(force = true)
                    ok(statePayload())
                }
                "POST /api/disconnect" -> {
                    updateUi(mapOf("offline" to true))
                    unregister()
                    declineIncomingCallsForOffline()
                    ok(statePayload())
                }
                "POST /api/audio" -> {
                    applyAudioSettings()
                    ok(statePayload())
                }
                "POST /api/call" -> ok(makeCall(body.optString("number"), body.optString("purpose", "main")))
                "CONNECT_LIVE" -> ok(JSONObject().put("subscribed", true))
                "CLOSE_LIVE" -> ok(JSONObject().put("subscribed", false))
                else -> handleCallAction(action, body)
            }
        } catch (e: Exception) {
            err(e.message ?: "error")
        }
    }

    private fun handleCallAction(action: String, body: JSONObject): JSONObject {
        val answer = Regex("^POST /api/call/(\\d+)/answer$").find(action)
        val decline = Regex("^POST /api/call/(\\d+)/decline$").find(action)
        val hangup = Regex("^POST /api/call/(\\d+)/hangup$").find(action)
        val hold = Regex("^POST /api/call/(\\d+)/hold$").find(action)
        val mute = Regex("^POST /api/call/(\\d+)/mute$").find(action)
        val dtmf = Regex("^POST /api/call/(\\d+)/dtmf$").find(action)
        val transfer = Regex("^POST /api/call/(\\d+)/transfer$").find(action)
        val complete = Regex("^POST /api/call/(\\d+)/complete-transfer$").find(action)
        val cancelConsult = Regex("^POST /api/call/(\\d+)/cancel-consult$").find(action)
        val swap = Regex("^POST /api/call/(\\d+)/swap$").find(action)

        return when {
            answer != null -> {
                val id = answer.groupValues[1].toInt()
                notifier.stop(id)
                callAction(id) { it.accept() }
            }
            decline != null -> {
                val id = decline.groupValues[1].toInt()
                notifier.stop(id)
                callAction(id) { it.decline(Reason.Declined) }
            }
            hangup != null -> {
                val id = hangup.groupValues[1].toInt()
                notifier.stop(id)
                callAction(id) { it.terminate() }
            }
            hold != null -> callAction(hold.groupValues[1].toInt()) {
                setHold(it, body.optBoolean("hold", true))
            }
            mute != null -> callAction(mute.groupValues[1].toInt()) {
                core?.isMicEnabled = !body.optBoolean("mute", true)
            }
            dtmf != null -> callAction(dtmf.groupValues[1].toInt()) { c ->
                c.sendDtmfs(body.optString("digits"))
            }
            transfer != null -> ok(
                transferCall(
                    transfer.groupValues[1].toInt(),
                    body.optString("number"),
                    body.optString("mode", "blind"),
                )
            )
            complete != null -> ok(
                completeTransfer(
                    complete.groupValues[1].toInt(),
                    body.optInt("targetCallId"),
                )
            )
            cancelConsult != null -> ok(cancelConsult(cancelConsult.groupValues[1].toInt()))
            swap != null -> ok(
                swapCalls(
                    swap.groupValues[1].toInt(),
                    body.optInt("otherCallId"),
                )
            )
            else -> err("Unknown action: $action")
        }
    }

    private fun ok(result: JSONObject): JSONObject = JSONObject().put("ok", true).put("result", result)
    private fun err(message: String): JSONObject = JSONObject().put("ok", false).put("error", message)

    private fun statePayload(): JSONObject = JSONObject()
        .put("settings", publicSettings())
        .put("snapshot", snapshot())
        .put("engineError", JSONObject.NULL)
        .put("version", "android-1.0.4")

    private fun publicSettings(): JSONObject {
        val copy = JSONObject(settings.toString())
        val sip = copy.optJSONObject("sip") ?: JSONObject()
        val hasPassword = sip.optString("password").isNotEmpty()
        sip.remove("password")
        sip.put("hasPassword", hasPassword)
        copy.put("sip", sip)
        return copy
    }

    private fun snapshot(): JSONObject {
        val calls = JSONArray()
        callsById.forEach { (id, call) ->
            if (endedAt[id] == null) calls.put(callJson(id, call))
        }
        return JSONObject()
            .put("account", accountSnapshot())
            .put("calls", calls)
            .put("devices", devicesPayload())
            .put("settings", publicSettings())
            .put("ts", System.currentTimeMillis())
    }

    private fun accountSnapshot(): JSONObject {
        val sip = settings.optJSONObject("sip") ?: JSONObject()
        val ui = settings.optJSONObject("ui") ?: JSONObject()
        val host = sip.optString("host").trim()
        val username = sip.optString("username").trim()
        val configured = host.isNotEmpty() && username.isNotEmpty()
        val offline = ui.optBoolean("offline")
        val account = core?.defaultAccount
        val registered = account?.state == RegistrationState.Ok
        val connected = configured && !offline && account != null
        val domain = sip.optString("domain").ifBlank { host }
        val status = when {
            registered -> "Зарегистрирован"
            !configured -> "Не подключено"
            offline || account == null -> "Отключено"
            else -> registrationStatus.ifBlank { "Не зарегистрирован" }
        }
        return JSONObject()
            .put("configured", configured)
            .put("connected", connected)
            .put("registered", registered)
            .put("status", status)
            .put("code", registrationCode)
            .put("expires", sip.optInt("expires", 300))
            .put("uri", if (configured) "$username@$domain" else "")
            .put("server", if (configured) "$host:${sip.optInt("port", 5060)}/${sip.optString("transport", "udp")}" else "")
    }

    private fun devicesPayload(): JSONObject {
        val items = JSONArray()
        val devices = core?.audioDevices ?: emptyArray()
        for (device in devices) {
            val id = device.id ?: continue
            items.put(
                JSONObject()
                    .put("id", id)
                    .put("name", device.deviceName.ifBlank { id })
                    .put("type", device.type?.name ?: "Unknown")
                    .put("inputs", if (device.hasCapability(AudioDevice.Capabilities.CapabilityRecord)) 1 else 0)
                    .put("outputs", if (device.hasCapability(AudioDevice.Capabilities.CapabilityPlay)) 1 else 0)
            )
        }
        return JSONObject().put("items", items).put("nullAudio", devices.isEmpty())
    }

    private fun callJson(id: Int, call: Call): JSONObject {
        val state = when (call.state) {
            Call.State.IncomingReceived, Call.State.IncomingEarlyMedia -> "incoming"
            Call.State.OutgoingInit, Call.State.OutgoingProgress -> "connecting"
            Call.State.OutgoingRinging, Call.State.OutgoingEarlyMedia -> "early"
            Call.State.Connected, Call.State.StreamsRunning, Call.State.Updating -> "confirmed"
            Call.State.Paused, Call.State.Pausing, Call.State.PausedByRemote -> "confirmed"
            Call.State.Referred -> "confirmed"
            Call.State.Idle ->
                // Для входящего Idle означает, что звонок уже не существует;
                // не показываем его как «Соединение…» и не оставляем карточку.
                if (call.dir == Call.Dir.Incoming) "disconnected" else "connecting"
            Call.State.Released, Call.State.End, Call.State.Error -> "disconnected"
            else -> "connecting"
        }
        val remote = call.remoteAddress?.username ?: call.remoteAddress?.asStringUriOnly() ?: ""
        val started = startedAt[id] ?: System.currentTimeMillis().also { startedAt[id] = it }
        val answered = if (state == "confirmed") answeredAt[id] ?: started.also { answeredAt[id] = it } else answeredAt[id]
        val held = call.state == Call.State.Paused ||
            call.state == Call.State.Pausing ||
            call.state == Call.State.PausedByRemote
        return JSONObject()
            .put("id", id)
            .put("direction", if (call.dir == Call.Dir.Incoming) "in" else "out")
            .put("state", state)
            .put("stateText", stateText(state))
            .put("number", remote)
            .put("remoteUri", call.remoteAddress?.asStringUriOnly() ?: "")
            .put("name", call.remoteAddress?.displayName?.ifBlank { remote } ?: remote)
            .put("held", held)
            .put("remoteHold", false)
            .put("muted", core?.isMicEnabled == false)
            .put("startedAt", started)
            .put("answeredAt", answered ?: JSONObject.NULL)
            .put("endedAt", endedAt[id] ?: JSONObject.NULL)
            .put("purpose", purposes[id] ?: "main")
            .put("parentId", parents[id] ?: JSONObject.NULL)
            .put("transferTo", transferTargets[id] ?: JSONObject.NULL)
            .put("transferMode", transferModes[id] ?: JSONObject.NULL)
    }

    private fun stateText(state: String): String = when (state) {
        "incoming" -> "Входящий"
        "connecting" -> "Соединение…"
        "early" -> "Гудки…"
        "confirmed" -> "Разговор"
        "disconnected" -> "Завершён"
        else -> state
    }

    private fun ensureCallId(
        call: Call,
        purpose: String = "main",
        parentId: Int? = null,
    ): Int {
        // nativePointer — адрес объекта linphone_call_t, он не меняется при
        // пересоздании Java-обёртки Call в колбэках. callLog появляется не
        // сразу, а адрес как ключ не подходит: исходный звонок и консультация
        // на тот же номер получили бы один id. Ссылки в callsById не дают
        // нативному объекту освободиться, пока звонок отображается.
        val pointer = call.nativePointer
        val pointerKey = if (pointer != 0L) "ptr-$pointer" else null
        val callLogId = call.callLog?.callId?.takeIf { it.isNotBlank() }
        val logKey = callLogId?.let { "log-$it" }
        val remoteUri = call.remoteAddress?.asStringUriOnly()
        var existing = pointerKey?.let { callIds[it] } ?: logKey?.let { callIds[it] }

        // При завершении звонка Linphone иногда отдаёт колбэк уже с
        // nativePointer = 0. Чтобы не создать новый id, ищем уже известный
        // активный звонок с тем же направлением и адресом — иначе история
        // потеряет answeredAt и звонок запишется как пропущенный.
        if (existing == null && !remoteUri.isNullOrBlank()) {
            existing = callsById.entries.firstOrNull { (id, known) ->
                endedAt[id] == null &&
                    known.dir == call.dir &&
                    known.remoteAddress?.asStringUriOnly() == remoteUri
            }?.key
        }

        if (existing != null) {
            callsById[existing] = call
            if (pointerKey != null) callIds[pointerKey] = existing
            if (logKey != null) callIds[logKey] = existing
            // Колбэк состояния может прийти раньше, чем makeCall успеет
            // зарегистрировать консультацию, и создать запись с purpose=main.
            // Уточняем метку, не перезаписывая её значением по умолчанию.
            if (purpose != "main") purposes[existing] = purpose
            if (parentId != null) parents[existing] = parentId
            return existing
        }

        val id = nextId++
        val fallbackKey = logKey ?: remoteUri ?: "obj-${System.identityHashCode(call)}"
        if (pointerKey != null) callIds[pointerKey] = id
        callIds[fallbackKey] = id
        callsById[id] = call
        purposes[id] = purpose
        if (parentId != null) parents[id] = parentId
        startedAt[id] = call.callLog?.startDate?.takeIf { it > 0 } ?: System.currentTimeMillis()
        return id
    }

    private fun getCall(id: Int): Call = callsById[id] ?: throw IllegalArgumentException("Звонок не найден")

    private fun callAction(id: Int, fn: (Call) -> Unit): JSONObject {
        fn(getCall(id))
        emitSnapshot()
        return statePayload()
    }

    private fun makeCall(
        number: String,
        purpose: String = "main",
        parentId: Int? = null,
    ): JSONObject {
        val c = core ?: throw IllegalStateException("SIP ядро не запущено")
        val ui = settings.optJSONObject("ui") ?: JSONObject()
        if (ui.optBoolean("offline")) throw IllegalStateException("Режим офлайн")
        // DND относится к входящим; консультацию внутри активного звонка
        // нужно разрешать.
        if (purpose != "consult" && ui.optBoolean("dnd")) {
            throw IllegalStateException("Включён режим «Не беспокоить»")
        }
        val address = targetAddress(number)
        val params = c.createCallParams(null)
            ?: throw IllegalStateException("Не удалось создать параметры звонка")
        params.mediaEncryption = MediaEncryption.None
        val call = c.inviteAddressWithParams(address, params)
            ?: throw IllegalStateException("Не удалось создать звонок")
        ensureCallId(call, purpose, parentId)
        emitSnapshot()
        return statePayload()
    }

    private fun targetAddress(number: String): Address {
        val c = core ?: throw IllegalStateException("SIP ядро не запущено")
        val target = number.trim()
        if (target.isBlank()) throw IllegalArgumentException("Введите номер")
        val uri = if (
            target.startsWith("sip:", true) ||
            target.startsWith("sips:", true) ||
            target.startsWith("tel:", true)
        ) {
            target
        } else {
            val sip = settings.optJSONObject("sip") ?: JSONObject()
            val domain = sip.optString("domain").ifBlank { sip.optString("host") }
            if (domain.isBlank()) throw IllegalStateException("Сначала настройте SIP-сервер")
            "sip:$target@$domain"
        }
        return c.interpretUrl(uri) ?: throw IllegalArgumentException("Некорректный номер")
    }

    private fun transferCall(id: Int, number: String, mode: String): JSONObject {
        val parent = getCall(id)
        if (endedAt[id] != null || answeredAt[id] == null) {
            throw IllegalStateException("Звонок для перевода уже завершён")
        }
        val address = targetAddress(number)
        if (mode == "attended") {
            val existing = callsById.entries.firstOrNull { (callId, _) ->
                purposes[callId] == "consult" &&
                    parents[callId] == id &&
                    endedAt[callId] == null
            }
            if (existing != null) throw IllegalStateException("Консультация уже идёт")
            // По рекомендациям Asterisk: исходный абонент остаётся на
            // удержании, пока идёт разговор со вторым абонентом.
            setHold(parent, true)
            return try {
                makeCall(number, "consult", id)
            } catch (e: Exception) {
                setHold(parent, false)
                throw e
            }
        }

        transferTargets[id] = number.trim()
        transferModes[id] = "blind"
        val rc = parent.transferTo(address)
        if (rc < 0) {
            transferTargets.remove(id)
            transferModes.remove(id)
            throw IllegalStateException("Asterisk отклонил перевод")
        }
        emitSnapshot()
        return statePayload()
    }

    private fun completeTransfer(parentId: Int, targetCallId: Int): JSONObject {
        val parent = getCall(parentId)
        val target = getCall(targetCallId)
        if (
            purposes[targetCallId] != "consult" ||
            parents[targetCallId] != parentId
        ) {
            throw IllegalArgumentException("Некорректная консультационная линия")
        }
        if (endedAt[parentId] != null) {
            throw IllegalStateException("Исходный звонок уже завершён")
        }
        if (answeredAt[targetCallId] == null) {
            throw IllegalStateException("Абонент консультации ещё не ответил")
        }
        transferTargets[parentId] = remoteNumber(target)
        transferModes[parentId] = "attended"
        val rc = parent.transferToAnother(target)
        if (rc < 0) {
            transferTargets.remove(parentId)
            transferModes.remove(parentId)
            throw IllegalStateException("Asterisk отклонил перевод")
        }
        emitSnapshot()
        return statePayload()
    }

    private fun cancelConsult(consultCallId: Int): JSONObject {
        val consult = getCall(consultCallId)
        if (purposes[consultCallId] != "consult") {
            throw IllegalArgumentException("Это не консультационная линия")
        }
        consult.terminate()
        resumeParentIfNeeded(consultCallId)
        emitSnapshot()
        return statePayload()
    }

    private fun swapCalls(callId: Int, otherCallId: Int): JSONObject {
        val first = getCall(callId)
        val second = getCall(otherCallId)
        if (isHeld(first)) {
            setHold(first, false)
            setHold(second, true)
        } else {
            setHold(first, true)
            setHold(second, false)
        }
        emitSnapshot()
        return statePayload()
    }

    private fun isHeld(call: Call): Boolean =
        call.state == Call.State.Paused || call.state == Call.State.Pausing

    private fun setHold(call: Call, hold: Boolean) {
        val state = call.state
        if (hold) {
            if (state == Call.State.Paused || state == Call.State.Pausing) return
            val rc = call.pause()
            if (rc < 0) throw IllegalStateException("Не удалось удержать звонок")
        } else {
            if (state != Call.State.Paused && state != Call.State.Pausing) return
            val rc = call.resume()
            if (rc < 0) throw IllegalStateException("Не удалось снять удержание")
        }
    }

    private fun resumeParentIfNeeded(consultCallId: Int) {
        val parentId = parents[consultCallId] ?: return
        // При успешном переводе возвращать исходный звонок не нужно.
        if (transferTargets[parentId] != null) return
        val parent = callsById[parentId] ?: return
        if (endedAt[parentId] != null) return
        try {
            setHold(parent, false)
        } catch (_: Exception) {
        }
    }

    private fun remoteNumber(call: Call): String =
        call.remoteAddress?.username?.takeIf { it.isNotBlank() }
            ?: call.remoteAddress?.asStringUriOnly().orEmpty()

    private fun remoteName(call: Call): String =
        call.remoteAddress?.displayName?.takeIf { it.isNotBlank() }
            ?: remoteNumber(call)

    /** Отклонение входящего из уведомления (кнопка «Отклонить»). */
    fun declineFromExternal(id: Int) {
        val call = callsById[id] ?: core?.currentCall ?: return
        try {
            call.decline(Reason.Declined)
        } catch (_: Exception) {
        }
        notifier.stop(id)
        emitSnapshot()
    }

    private fun declineIncomingCallsForOffline() {
        notifier.stop()
        callsById.forEach { (_, call) ->
            when (call.state) {
                Call.State.IncomingReceived, Call.State.IncomingEarlyMedia -> {
                    try {
                        call.decline(Reason.Busy)
                    } catch (_: Exception) {
                    }
                }
                else -> {}
            }
        }
        emitSnapshot()
    }

    private fun saveSettings(patch: JSONObject): JSONObject {
        settings = merge(settings, patch)
        persistSettings()
        applyAudioSettings()
        applySettings(force = true)
        val ui = settings.optJSONObject("ui")
        val audio = settings.optJSONObject("audio")
        if (ui?.optBoolean("dnd") == true || audio?.optBoolean("ringEnabled") == false) {
            notifier.stop()
        }
        return statePayload()
    }

    private fun merge(base: JSONObject, patch: JSONObject): JSONObject {
        val result = JSONObject(base.toString())
        val keys = patch.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            val value = patch.opt(key)
            if (value is JSONObject && result.opt(key) is JSONObject) {
                result.put(key, merge(result.getJSONObject(key), value))
            } else {
                result.put(key, value)
            }
        }
        return result
    }

    private fun updateUi(patch: Map<String, Any>) {
        val ui = settings.optJSONObject("ui") ?: JSONObject()
        patch.forEach { (key, value) -> ui.put(key, value) }
        settings.put("ui", ui)
        persistSettings()
        applySettings(force = true)
    }

    private fun applyTransports() {
        val c = core ?: return
        val localPort = (settings.optJSONObject("sip") ?: JSONObject()).optInt("localPort", 0)
        if (localPort > 0) {
            val transports = c.transports ?: return
            transports.udpPort = localPort
            c.transports = transports
        }
    }

    private fun applySettings(force: Boolean = false) {
        val sip = settings.optJSONObject("sip") ?: JSONObject()
        val ui = settings.optJSONObject("ui") ?: JSONObject()
        val key = listOf(
            sip.optString("host"),
            sip.optString("domain"),
            sip.optString("username"),
            sip.optString("authId"),
            sip.optString("password"),
            sip.optInt("port", 5060),
            sip.optString("transport", "udp"),
            sip.optInt("expires", 300),
            ui.optBoolean("offline"),
        ).joinToString("|")
        if (!force && key == lastConfigKey) return
        lastConfigKey = key

        val c = core ?: return
        c.clearAccounts()
        c.clearAllAuthInfo()
        if (ui.optBoolean("offline")) {
            c.defaultAccount = null
            emitSnapshot()
            return
        }

        val host = sip.optString("host").trim()
        val username = sip.optString("username").trim()
        if (host.isEmpty() || username.isEmpty()) {
            c.defaultAccount = null
            emitSnapshot()
            return
        }

        val domain = sip.optString("domain").ifBlank { host }
        val port = sip.optInt("port", 5060)
        val transport = sip.optString("transport", "udp").lowercase()
        val identity = c.interpretUrl("sip:$username@$domain")
        val proxy = c.interpretUrl("sip:$host:$port;transport=$transport")
        if (identity == null || proxy == null) {
            emitToast("Не удалось разобрать SIP-адрес", "error")
            emitSnapshot()
            return
        }

        val params = c.createAccountParams() ?: return
        params.identityAddress = identity
        params.serverAddress = proxy
        params.isRegisterEnabled = true
        params.expires = sip.optInt("expires", 300)

        // Factory.createAuthInfo(username, userid, password, ha1, realm, domain)
        val auth = Factory.instance().createAuthInfo(
            username,
            sip.optString("authId").ifBlank { username },
            sip.optString("password"),
            "",
            "",
            domain,
        )
        c.addAuthInfo(auth)
        val account = c.createAccount(params) ?: return
        c.addAccount(account)
        c.defaultAccount = account
        registrationCode = 0
        registrationStatus = ""
        emitSnapshot()
    }

    private fun unregister() {
        core?.clearAccounts()
        core?.clearAllAuthInfo()
        core?.defaultAccount = null
        registrationCode = 0
        registrationStatus = ""
        emitSnapshot()
    }

    private fun applyAudioSettings() {
        val c = core ?: return
        val audio = settings.optJSONObject("audio") ?: return
        val devices = c.audioDevices ?: return
        val inputId = audio.optInt("inputDevice", -1)
        val outputId = audio.optInt("outputDevice", -1)
        if (inputId >= 0) {
            devices.firstOrNull { it.id == inputId.toString() || it.id.toIntOrNull() == inputId }?.let {
                c.inputAudioDevice = it
            }
        }
        if (outputId >= 0) {
            devices.firstOrNull { it.id == outputId.toString() || it.id.toIntOrNull() == outputId }?.let {
                c.outputAudioDevice = it
            }
        }
    }

    private fun emitSnapshot() {
        syncProximityLock()
        emitEvent("snapshot", snapshot())
    }

    private fun emitToast(text: String, kind: String = "info") {
        emitEvent("toast", JSONObject().put("text", text).put("kind", kind))
    }

    private fun emitEvent(type: String, data: JSONObject) {
        emit(JSONObject().put("type", type).put("data", data))
    }

    override fun onCallStateChanged(core: Core, call: Call, state: Call.State?, message: String) {
        val terminal =
            state == Call.State.Released ||
                state == Call.State.End ||
                state == Call.State.Error
        val incomingFinished =
            terminal || (call.dir == Call.Dir.Incoming && state == Call.State.Idle)

        // Если удалённая сторона положила трубку до ответа (CANCEL) или после
        // разговора, Linphone может вызвать колбэк уже с nativePointer = 0.
        // Тогда ensureCallId() создаст новый id, и stop(id) не остановит
        // мелодию/уведомление, запущенные под старым id. Поэтому для входящего
        // завершённого вызова останавливаем notifier целиком, не по id.
        if (incomingFinished) {
            notifier.stop()
        }

        val id = ensureCallId(call)
        if (state == Call.State.Connected || state == Call.State.StreamsRunning) {
            if (answeredAt[id] == null) answeredAt[id] = System.currentTimeMillis()
        }
        if (state == Call.State.IncomingReceived) {
            val ui = settings.optJSONObject("ui") ?: JSONObject()
            val offline = ui.optBoolean("offline") == true
            val dnd = ui.optBoolean("dnd") == true
            if (offline) {
                call.decline(Reason.Busy)
                notifier.stop(id)
                emitToast("Режим офлайн: входящий отклонён", "warn")
            } else if (dnd) {
                call.decline(Reason.Declined)
                notifier.stop(id)
                emitToast("Режим «Не беспокоить»: входящий отклонён", "warn")
            } else {
                // Системная мелодия, вибрация и full-screen уведомление.
                notifier.start(id, remoteName(call), remoteNumber(call))
            }
        }
        if (
            state == Call.State.Connected ||
            state == Call.State.StreamsRunning
        ) {
            // Останавливаем мелодию только своего звонка: обновление состояния
            // второго звонка не должно обрывать рингтон первого.
            notifier.stop(id)
        }
        if (terminal) {
            if (endedAt[id] == null) {
                if (purposes[id] == "consult") {
                    // Консультационная нога не попадает в журнал. Если перевод
                    // не был завершён, возвращаем исходный звонок с удержания.
                    endedAt[id] = System.currentTimeMillis()
                    resumeParentIfNeeded(id)
                } else {
                    val transferState = call.getTransferState()
                    if (
                        transferTargets[id] != null &&
                        transferState == Call.State.Error
                    ) {
                        // Asterisk отклонил REFER (например, 406/603). Не показываем
                        // звонок как переданный, если перевод фактически не прошёл.
                        transferTargets.remove(id)
                        transferModes.remove(id)
                    }
                    appendHistory(id, call, state)
                }
            }
        }
        if (incomingFinished) {
            // Ещё раз гарантируем сброс уведомления, даже если appendHistory
            // или обработка перевода выбросили исключение.
            notifier.stop()
        }
        emitSnapshot()
    }

    override fun onAccountRegistrationStateChanged(
        core: Core,
        account: Account,
        state: RegistrationState?,
        message: String,
    ) {
        registrationCode = account.errorInfo?.protocolCode ?: 0
        registrationStatus = account.errorInfo?.reason?.name ?: state?.name ?: message
        emitSnapshot()
    }

    override fun onRegistrationStateChanged(
        core: Core,
        cfg: ProxyConfig,
        state: RegistrationState?,
        message: String,
    ) {
        emitSnapshot()
    }

    private fun appendHistory(id: Int, call: Call, state: Call.State?) {
        val now = System.currentTimeMillis()
        endedAt[id] = now
        val record = callJson(id, call)
        record.put("endedAt", now)
        val answered = answeredAt[id]
        val duration = if (answered != null) (now - answered) / 1000 else 0L
        record.put("durationSec", duration)
        record.put("transferred", transferTargets[id] != null)
        record.put(
            "status",
            when {
                state == Call.State.Error -> "error"
                call.dir == Call.Dir.Incoming && answered == null -> "missed"
                answered != null -> "answered"
                call.dir == Call.Dir.Incoming -> "declined"
                else -> "noanswer"
            },
        )
        try {
            historyFile.appendText(record.toString() + "\n", Charsets.UTF_8)
        } catch (_: Exception) {
        }
        emitEvent("call_ended", record)
    }

    private fun readHistory(since: Long, limit: Int): JSONObject {
        val items = JSONArray()
        if (historyFile.exists()) {
            historyFile.readLines(Charsets.UTF_8).takeLast(maxOf(limit, 1)).forEach { line ->
                try {
                    val item = JSONObject(line)
                    val stamp = item.optLong("endedAt", item.optLong("startedAt", 0))
                    if (stamp > since) items.put(item)
                } catch (_: Exception) {
                }
            }
        }
        return JSONObject().put("items", items).put("now", System.currentTimeMillis())
    }

    private fun persistSettings() {
        try {
            File(context.filesDir, "settings.json").writeText(settings.toString(), Charsets.UTF_8)
        } catch (_: Exception) {
        }
    }

    private fun loadSettings() {
        try {
            val file = File(context.filesDir, "settings.json")
            if (file.exists()) settings = merge(defaultSettings(), JSONObject(file.readText(Charsets.UTF_8)))
        } catch (_: Exception) {
            settings = defaultSettings()
        }
    }

    private fun defaultSettings(): JSONObject = JSONObject(
        """
        {
          "sip": {
            "host": "", "port": 5060, "transport": "udp", "username": "", "authId": "",
            "password": "", "domain": "", "displayName": "", "localPort": 0, "expires": 300
          },
          "audio": {
            "inputDevice": -1, "outputDevice": -1, "ringDevice": -1,
            "ringVolume": 0.6, "ringEnabled": true
          },
          "ui": {
            "notifications": true, "autoAnswer": false, "autoAnswerDelay": 2,
            "accentColor": "#38bdf8", "opacity": 1.0, "startWithWindows": false,
            "showOnIncoming": true, "offline": false, "dnd": false
          }
        }
        """.trimIndent()
    )

    fun destroy() {
        notifier.stop()
        if (instance === this) instance = null
        try { if (proximityWakeLock?.isHeld == true) proximityWakeLock?.release() } catch (_: Exception) {}
        proximityWakeLock = null
        try {
            core?.removeListener(this)
            core?.stop()
        } catch (_: Exception) {
        }
        core = null
    }
}

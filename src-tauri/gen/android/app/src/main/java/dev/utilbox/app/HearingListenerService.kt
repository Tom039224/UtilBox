// SPDX-License-Identifier: BSD-3-Clause
// Copyright (c) 2026 Kirsikka (GitHub: Tom039224)

package dev.utilbox.app

import android.content.ComponentName
import android.content.Context
import android.database.ContentObserver
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.session.MediaController
import android.media.session.MediaSession
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.service.notification.NotificationListenerService

/**
 * Records local media playback (app, output device, volume) into [HearingLog].
 *
 * Notification-listener access is what grants MediaSessionManager.getActiveSessions,
 * and the system keeps this service bound, so no foreground service is needed.
 * Notifications themselves are ignored.
 */
class HearingListenerService : NotificationListenerService() {
  private val handler = Handler(Looper.getMainLooper())
  private var sessionManager: MediaSessionManager? = null
  private var audioManager: AudioManager? = null
  private val controllers = mutableMapOf<MediaSession.Token, Pair<MediaController, MediaController.Callback>>()
  private var connected = false
  private var ticking = false

  private val sessionsListener = MediaSessionManager.OnActiveSessionsChangedListener { list ->
    trackSessions(list.orEmpty())
    sample()
  }

  private val volumeObserver = object : ContentObserver(handler) {
    override fun onChange(selfChange: Boolean) = sample()
  }

  private val deviceCallback = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) = sample()
    override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) = sample()
  }

  private val tick = object : Runnable {
    override fun run() {
      ticking = false
      sample()
    }
  }

  override fun onListenerConnected() {
    super.onListenerConnected()
    if (connected) return
    connected = true
    val component = ComponentName(this, HearingListenerService::class.java)
    val sm = getSystemService(Context.MEDIA_SESSION_SERVICE) as MediaSessionManager
    val am = getSystemService(Context.AUDIO_SERVICE) as AudioManager
    sessionManager = sm
    audioManager = am
    runCatching {
      sm.addOnActiveSessionsChangedListener(sessionsListener, component, handler)
      trackSessions(sm.getActiveSessions(component))
    }
    contentResolver.registerContentObserver(Settings.System.CONTENT_URI, true, volumeObserver)
    am.registerAudioDeviceCallback(deviceCallback, handler)
    sample()
  }

  override fun onListenerDisconnected() {
    teardown()
    super.onListenerDisconnected()
  }

  override fun onDestroy() {
    teardown()
    super.onDestroy()
  }

  private fun teardown() {
    if (!connected) return
    connected = false
    handler.removeCallbacks(tick)
    ticking = false
    runCatching { sessionManager?.removeOnActiveSessionsChangedListener(sessionsListener) }
    trackSessions(emptyList())
    runCatching { contentResolver.unregisterContentObserver(volumeObserver) }
    runCatching { audioManager?.unregisterAudioDeviceCallback(deviceCallback) }
    HearingLog.update(this, null, System.currentTimeMillis())
  }

  /** Keeps one callback per active session; drops callbacks of sessions that went away. */
  private fun trackSessions(list: List<MediaController>) {
    val tokens = list.map { it.sessionToken }.toSet()
    val stale = controllers.keys.filter { it !in tokens }
    for (token in stale) {
      controllers.remove(token)?.let { (c, cb) -> c.unregisterCallback(cb) }
    }
    for (c in list) {
      if (c.sessionToken in controllers) continue
      val cb = object : MediaController.Callback() {
        override fun onPlaybackStateChanged(state: PlaybackState?) = sample()
        override fun onSessionDestroyed() {
          controllers.remove(c.sessionToken)?.let { (ctl, old) -> ctl.unregisterCallback(old) }
          sample()
        }
      }
      c.registerCallback(cb, handler)
      controllers[c.sessionToken] = c to cb
    }
  }

  private fun sample() {
    if (!connected) return
    val now = System.currentTimeMillis()
    val s = runCatching { currentSample() }.getOrNull()
    HearingLog.update(this, s, now)
    if (s != null) {
      if (!ticking) {
        ticking = true
        handler.postDelayed(tick, TICK_MS)
      }
    } else {
      handler.removeCallbacks(tick)
      ticking = false
    }
  }

  private fun currentSample(): HearingSample? {
    val am = audioManager ?: return null
    if (!am.isMusicActive) return null
    val playing = controllers.values.map { it.first }.filter { c ->
      c.playbackState?.state == PlaybackState.STATE_PLAYING &&
        c.playbackInfo?.playbackType != MediaController.PlaybackInfo.PLAYBACK_TYPE_REMOTE
    }
    val controller = playing.firstOrNull { it.packageName == SPOTIFY } ?: playing.firstOrNull() ?: return null
    val output = activeOutput(am)
    val index = am.getStreamVolume(AudioManager.STREAM_MUSIC)
    val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
    val volumeDb = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && output != null) {
      runCatching { am.getStreamVolumeDb(AudioManager.STREAM_MUSIC, index, output.type).toDouble() }
        .getOrNull()
        ?.takeIf { it.isFinite() }
    } else {
      null
    }
    return HearingSample(
      pkg = controller.packageName,
      device = output?.let { kindOf(it.type) } ?: "other",
      deviceName = output?.productName?.toString()?.takeIf { it.isNotBlank() },
      index = index,
      max = max,
      volumeDb = volumeDb,
    )
  }

  private fun activeOutput(am: AudioManager): AudioDeviceInfo? {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      val attrs = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build()
      runCatching { am.getAudioDevicesForAttributes(attrs).firstOrNull() }.getOrNull()?.let { return it }
    }
    val order = listOf("bluetooth", "wired", "speaker", "other")
    return am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
      .minByOrNull { order.indexOf(kindOf(it.type)) }
  }

  companion object {
    private const val SPOTIFY = "com.spotify.music"
    private const val TICK_MS = 60_000L

    fun kindOf(type: Int): String = when (type) {
      AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
      AudioDeviceInfo.TYPE_BLE_HEADSET,
      AudioDeviceInfo.TYPE_BLE_BROADCAST,
      AudioDeviceInfo.TYPE_HEARING_AID -> "bluetooth"
      AudioDeviceInfo.TYPE_WIRED_HEADSET,
      AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
      AudioDeviceInfo.TYPE_USB_HEADSET -> "wired"
      AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "speaker"
      else -> "other"
    }
  }
}

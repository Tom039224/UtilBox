// SPDX-License-Identifier: BSD-3-Clause
// Copyright (c) 2026 Kirsikka (GitHub: Tom039224)

package dev.utilbox.app

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** One observation of local media playback: what plays, where, and how loud. */
data class HearingSample(
  val pkg: String,
  val device: String,
  val deviceName: String?,
  val index: Int,
  val max: Int,
  val volumeDb: Double?,
) {
  /** Segments are split whenever any of these change. */
  fun sameKey(o: HearingSample): Boolean =
    pkg == o.pkg && device == o.device && deviceName == o.deviceName && index == o.index && max == o.max

  fun writeTo(json: JSONObject): JSONObject {
    json.put("pkg", pkg).put("device", device).put("index", index).put("max", max)
    if (deviceName != null) json.put("deviceName", deviceName)
    if (volumeDb != null) json.put("volumeDb", volumeDb)
    return json
  }

  companion object {
    fun from(json: JSONObject): HearingSample = HearingSample(
      pkg = json.getString("pkg"),
      device = json.getString("device"),
      deviceName = if (json.isNull("deviceName")) null else json.optString("deviceName"),
      index = json.getInt("index"),
      max = json.getInt("max"),
      volumeDb = if (json.isNull("volumeDb")) null else json.getDouble("volumeDb"),
    )
  }
}

/**
 * Listening segments shared by [HearingListenerService] and [UtilPlugin].
 *
 * Closed segments are JSON lines in filesDir/hearing/segments.jsonl; the open
 * one lives in SharedPreferences so a process death loses at most one tick.
 */
object HearingLog {
  /** An open segment not refreshed for this long is treated as dead. */
  const val STALE_MS = 3 * 60 * 1000L
  private const val RETAIN_MS = 8 * 24 * 60 * 60 * 1000L
  private const val PREFS = "utilbox_hearing"
  private const val KEY_OPEN = "open"

  private class Open(val start: Long, var lastSeen: Long, val sample: HearingSample)

  private fun file(ctx: Context) = File(ctx.filesDir, "hearing/segments.jsonl")

  private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  private fun readOpen(ctx: Context): Open? {
    val text = prefs(ctx).getString(KEY_OPEN, null) ?: return null
    return runCatching {
      val json = JSONObject(text)
      Open(json.getLong("start"), json.getLong("lastSeen"), HearingSample.from(json))
    }.getOrNull()
  }

  private fun writeOpen(ctx: Context, open: Open?) {
    val editor = prefs(ctx).edit()
    if (open == null) {
      editor.remove(KEY_OPEN)
    } else {
      val json = open.sample.writeTo(JSONObject().put("start", open.start).put("lastSeen", open.lastSeen))
      editor.putString(KEY_OPEN, json.toString())
    }
    editor.apply()
  }

  /** Records [sample] (null when nothing plays) as of [now]. */
  @Synchronized
  fun update(ctx: Context, sample: HearingSample?, now: Long) {
    val open = readOpen(ctx)
    if (open != null) {
      val fresh = now - open.lastSeen <= STALE_MS
      if (fresh && sample != null && open.sample.sameKey(sample)) {
        open.lastSeen = now
        writeOpen(ctx, open)
        return
      }
      append(ctx, open.start, if (fresh) now else open.lastSeen, open.sample, now)
    }
    writeOpen(ctx, sample?.let { Open(now, now, it) })
  }

  private fun append(ctx: Context, start: Long, end: Long, sample: HearingSample, now: Long) {
    val f = file(ctx)
    f.parentFile?.mkdirs()
    val cutoff = now - RETAIN_MS
    val line = sample.writeTo(JSONObject().put("start", start).put("end", end)).toString()
    if (f.isFile) {
      val lines = f.readLines()
      val kept = lines.filter { l -> parse(l)?.let { it.getLong("end") >= cutoff } ?: false }
      if (kept.size != lines.size) {
        f.writeText((kept + line).joinToString("\n", postfix = "\n"))
        return
      }
    }
    if (end >= cutoff) f.appendText(line + "\n")
  }

  private fun parse(line: String): JSONObject? {
    if (line.isBlank()) return null
    return runCatching {
      JSONObject(line).also {
        it.getLong("start")
        it.getLong("end")
        HearingSample.from(it)
      }
    }.getOrNull()
  }

  /** Segments of the last 8 days, including the open one. */
  @Synchronized
  fun snapshot(ctx: Context, now: Long): JSONArray {
    val out = JSONArray()
    val cutoff = now - RETAIN_MS
    val f = file(ctx)
    if (f.isFile) {
      f.forEachLine { l -> parse(l)?.let { if (it.getLong("end") > cutoff) out.put(it) } }
    }
    readOpen(ctx)?.let { open ->
      val fresh = now - open.lastSeen <= STALE_MS
      val json = open.sample.writeTo(
        JSONObject().put("start", open.start).put("end", if (fresh) now else open.lastSeen),
      )
      if (fresh) json.put("ongoing", true)
      out.put(json)
    }
    return out
  }

  @Synchronized
  fun clear(ctx: Context) {
    file(ctx).delete()
    writeOpen(ctx, null)
  }
}

package com.multidevicecontext.mobile

import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.util.UUID
import org.json.JSONObject

internal const val VOICE_CONTENT_TYPE = "audio/mp4"
internal const val VOICE_FILE_NAME = "Voice note.m4a"
internal const val VOICE_READ_CHUNK = 512 * 1024
internal const val VOICE_MAX_READ_CHUNK = 1024 * 1024

internal fun isVoiceId(value: String) =
    NativePolicy.contextId("multi-device-context://context/$value") == value.lowercase()

internal data class VoiceOwner(val uid: String, val deviceId: String) {
    init {
        require(Regex("^[A-Za-z0-9_-]{1,128}$").matches(uid) && isVoiceId(deviceId))
    }
}
internal enum class VoiceAccess {
    OWN, ALL;

    companion object {
        fun parse(value: String) = when (value) {
            "own" -> OWN
            "all" -> ALL
            else -> throw IllegalArgumentException("Invalid device access")
        }
    }

    val wireValue get() = name.lowercase()
}

internal data class VoiceDestination(val contextId: String, val createsContext: Boolean, val originDeviceId: String? = null) {
    init { require(isVoiceId(contextId) && (originDeviceId == null || isVoiceId(originDeviceId))) }

    fun allowed(owner: VoiceOwner, mode: VoiceAccess) = mode == VoiceAccess.ALL ||
        createsContext || originDeviceId == owner.deviceId
}
internal data class VoiceCapture(val owner: VoiceOwner, val destination: VoiceDestination, val itemId: String, val createdAt: Long) {
    init {
        require(UUID.fromString(itemId).toString() == itemId && createdAt > 0)
    }
}
internal data class VoiceEntry(
    val capture: VoiceCapture, val size: Long, val failed: Boolean = false, val durationMs: Int? = null,
) {
    init {
        require(size in 1..NativePolicy.MAX_FILE)
        require(durationMs == null || durationMs > 0)
    }
}

/** Stage audio and metadata together, and expose an entry only after the parent directory is synced. */
internal class VoiceOutbox(private val root: File, private val syncDirectory: (File) -> Unit) {
    private val entries = mutableMapOf<String, VoiceEntry>()

    init {
        if (root.mkdirs()) syncDirectory(requireNotNull(root.parentFile))
        check(root.isDirectory)
        root.listFiles().orEmpty().filter { it.isDirectory }.forEach { directory ->
            if (directory.name.endsWith(".partial") || directory.name.endsWith(".deleted")) {
                directory.deleteRecursively()
            } else {
                runCatching { load(directory) }.getOrNull()?.let { entries[it.capture.itemId] = it }
            }
        }
    }

    private fun staged(id: String) = File(root, "$id.partial")
    private fun committed(id: String) = File(root, id)
    private fun audio(directory: File) = File(directory, "audio.m4a")
    fun audio(entry: VoiceEntry) = audio(committed(entry.capture.itemId))

    @Synchronized fun prepare(capture: VoiceCapture): File {
        check(!committed(capture.itemId).exists())
        return audio(staged(capture.itemId).also { check(it.mkdir()) })
    }

    @Synchronized fun discard(capture: VoiceCapture) {
        staged(capture.itemId).deleteRecursively()
    }

    @Synchronized fun commit(capture: VoiceCapture, durationMs: Int? = null): VoiceEntry {
        val staging = staged(capture.itemId)
        val file = audio(staging)
        val entry = VoiceEntry(capture, file.length(), durationMs = durationMs)
        RandomAccessFile(file, "rw").use { it.fd.sync() }
        writeMetadata(staging, entry)
        val destination = committed(capture.itemId)
        check(!destination.exists() && staging.renameTo(destination))
        syncDirectory(root)
        entries[capture.itemId] = entry
        return entry
    }

    @Synchronized fun entries(owner: VoiceOwner): List<VoiceEntry> =
        entries.values.filter { it.capture.owner == owner }.sortedBy { it.capture.createdAt }

    @Synchronized fun find(owner: VoiceOwner, contextId: String, itemId: String): VoiceEntry? =
        entries[itemId]?.takeIf { it.capture.owner == owner && it.capture.destination.contextId == contextId }

    @Synchronized fun read(entry: VoiceEntry, offset: Int, length: Int): ByteArray {
        require(offset >= 0 && offset <= entry.size && length in 1..VOICE_MAX_READ_CHUNK)
        check(entries[entry.capture.itemId] == entry)
        return RandomAccessFile(audio(entry), "r").use { file ->
            file.seek(offset.toLong())
            ByteArray(minOf(entry.size - offset, length.toLong()).toInt()).also { file.readFully(it) }
        }
    }

    @Synchronized fun updateFailure(entry: VoiceEntry, failed: Boolean) {
        val id = entry.capture.itemId
        check(entries[id] == entry)
        val next = entry.copy(failed = failed)
        writeMetadata(committed(id), next)
        entries[id] = next
    }

    @Synchronized fun remove(entry: VoiceEntry) {
        val id = entry.capture.itemId
        if (entries[id] != entry) return
        val detached = File(root, "$id.deleted")
        check(committed(id).renameTo(detached))
        entries.remove(id)
        syncDirectory(root)
        detached.deleteRecursively()
    }

    private fun writeMetadata(directory: File, entry: VoiceEntry) {
        val capture = entry.capture
        val metadata = JSONObject()
            .put("uid", capture.owner.uid).put("deviceId", capture.owner.deviceId)
            .put("contextId", capture.destination.contextId).put("createsContext", capture.destination.createsContext)
            .put("originDeviceId", capture.destination.originDeviceId)
            .put("itemId", capture.itemId).put("createdAt", capture.createdAt)
            .put("size", entry.size).put("failed", entry.failed).put("durationMs", entry.durationMs)
        val temporary = File(directory, "voice.json.tmp")
        FileOutputStream(temporary).use { it.write(metadata.toString().toByteArray()); it.fd.sync() }
        check(temporary.renameTo(File(directory, "voice.json")))
        syncDirectory(directory)
    }

    private fun load(directory: File): VoiceEntry {
        val manifest = File(directory, "voice.json")
        require(manifest.length() in 1..4096)
        val value = JSONObject(manifest.readText())
        val capture = VoiceCapture(
            VoiceOwner(value.getString("uid"), value.getString("deviceId")),
            VoiceDestination(value.getString("contextId"), value.getBoolean("createsContext"),
                value.optString("originDeviceId").takeIf { it.isNotEmpty() }),
            value.getString("itemId"), value.getLong("createdAt")
        )
        val size = value.getLong("size")
        require(capture.itemId == directory.name && audio(directory).isFile && audio(directory).length() == size)
        val durationMs = (value.opt("durationMs") as? Int)?.takeIf { it > 0 }
        return VoiceEntry(capture, size, value.optBoolean("failed"), durationMs)
    }
}
